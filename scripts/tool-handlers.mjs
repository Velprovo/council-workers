import {
  CONFIG_PATH, formatConfigSummary, readSavedConfig, resetConfig, updateConfig,
} from "./config.mjs";
import { getLiveModelPresets } from "./model-presets.mjs";
import { compareDecision, decisionStatus, rememberDecision } from "./decisions.mjs";
import { modelData, recordOutcome, syncCatalog } from "./model-data.mjs";
import { assessTask } from "./assessment.mjs";
import { testConnection } from "./connection.mjs";
import { integrateWorktree, verifyWorktreeGate } from "./gate.mjs";
import { collectWorkersHealth, probeCli } from "./health.mjs";
import { loadProjectPolicy } from "./project-policy.mjs";
import { resolveRoute } from "./routing.mjs";
import { listRunsAndOrphans, pruneOrphanWorktree } from "./runs.mjs";
import { SERVER_INFO, TOOLS } from "./tool-definitions.mjs";
import { runPanelist, runWorker } from "./workers.mjs";
import { cleanupWorktree, createWorktree, inspectWorktreeDiff } from "./worktrees.mjs";

function structured(data, text = JSON.stringify(data, null, 2)) {
  return { text, structuredContent: data, isError: false };
}

function persistConfig(action, patch) {
  const saved = action === "reset"
    ? { ...resetConfig(), presets: getLiveModelPresets(), decision: decisionStatus() }
    : { config: updateConfig(patch) };
  return structured({ ok: true, ...saved, configPath: CONFIG_PATH, savedAt: new Date().toISOString() });
}

// MCP clients do not all enforce inputSchema. Check the subset used by our tools
// before passing any flags, permission switches or paths to a subprocess.
function validateArguments(schema, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected tool arguments");
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key) || (key !== "expected_model" && typeof args[key] === "string" && !args[key].trim())) {
      throw new Error(`Missing required argument: ${key}`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument: ${key}`);
    const rule = schema.properties[key];
    const valid = rule.type === "array"
      ? Array.isArray(value) && value.every(v => typeof v === rule.items.type && v.trim())
      : value !== null && !Array.isArray(value) && typeof value === rule.type;
    if (!valid || (rule.enum && !rule.enum.includes(value)) ||
        (rule.type === "number" && (!Number.isFinite(value) || value < rule.minimum || value > rule.maximum))) {
      throw new Error(`Invalid argument: ${key}`);
    }
  }
}

export async function handleToolCall(name, args = {}) {
  if (name === "app_save_council_config") name = "save_council_config";
  if (name === "app_reset_council_config") name = "reset_council_config";
  const tool = TOOLS.find(item => item.name === name);
  if (!tool) return { text: `Unknown tool: ${name}`, isError: true };
  try {
    validateArguments(tool.inputSchema, args);
    return await dispatch(name, args);
  } catch (err) {
    return { text: err.message, structuredContent: { ok: false, error: err.message, configPath: CONFIG_PATH }, isError: true };
  }
}

async function dispatch(name, args) {
  switch (name) {
    case "open_council_config":
    case "get_council_config": {
      const config = readSavedConfig();
      const data = { config, configPath: CONFIG_PATH, presets: getLiveModelPresets(), decision: decisionStatus() };
      if (name === "open_council_config") {
        return structured({ ...data, serverVersion: SERVER_INFO.version }, formatConfigSummary(config));
      }
      return structured(data);
    }
    case "save_council_config":
      return persistConfig("save", args.config);
    case "reset_council_config":
      return persistConfig("reset");
    case "check_workers_health":
      return structured(await collectWorkersHealth());
    case "test_worker_connection": {
      const data = await testConnection(args);
      return { ...structured(data), isError: !data.ok };
    }
    case "test_decision_connection": {
      const { routing } = readSavedConfig();
      if (routing.mode !== "auto" || !routing.decision_enabled) throw new Error("Decision comparison is disabled");
      const sample = { kind: "feature", domain: "ui", scope: "multiple_files", contract: "internal",
        risk: "none", evidence: "confirmed", verification: "integration" };
      return structured(await compareDecision(sample, { requested_tier: "L2", effective_tier: "L2" }));
    }
    case "get_model_data":
      return structured(modelData());
    case "sync_model_catalog":
      await syncCatalog();
      return structured(modelData());
    case "record_model_outcome":
      recordOutcome(args.receipt, args.result);
      return structured({ ok: true });
    case "resolve_council_route": {
      const config = readSavedConfig();
      const loadedPolicy = args.repo_dir ? loadProjectPolicy(args.repo_dir) : { found: false, policy: null };
      const projectPolicy = loadedPolicy.policy;
      const assessment = assessTask(config.routing, args);
      let health;
      const ranking = config.routing.mode === "auto" && config.routing.selection.mode !== "off";
      if (assessment?.fast_path && !ranking && !projectPolicy?.min_tier) {
        // L0 needs no external panelists. Probe only its selected worker and Git
        // unless a regular fallback search or project min_tier escalation is needed.
        const target = config.routing.tiers.L1.worker;
        const id = target === "default" ? config.worker.default_worker : target;
        if (config.worker[id].enabled) {
          const [worker, git] = await Promise.all([probeCli(id, config), probeCli("git", config)]);
          if (worker.ok) health = { [id]: worker, git };
        }
      }
      health ??= await collectWorkersHealth(config);
      const plan = resolveRoute(config, health, args, ranking ? modelData() : undefined, projectPolicy);
      if (loadedPolicy.warning) plan.project_policy_warning = loadedPolicy.warning;
      if (config.routing.mode === "auto" && config.routing.decision_enabled) {
        if (!plan.assessment || plan.assessment.fast_path) {
          plan.decision = { status: plan.assessment ? "skipped_l0" : "no_profile" };
        } else {
          plan.decision = await compareDecision(args.task_profile, plan.assessment);
          plan.decision.recorded = rememberDecision(plan.assessment, plan.decision);
        }
      }
      return structured(plan);
    }
    case "run_council_panelist":
      return runPanelist(args);
    case "run_codebuddy_worker":
      return runWorker("codebuddy", args);
    case "run_codex_worker":
      return runWorker("codex", args);
    case "run_dsh_worker":
      return runWorker("dsh", args);
    case "create_worktree":
      return createWorktree(args);
    case "inspect_worktree_diff":
      return inspectWorktreeDiff(args);
    case "cleanup_worktree":
      return cleanupWorktree(args);
    case "verify_worktree_gate":
      return verifyWorktreeGate(args);
    case "integrate_worktree":
      return integrateWorktree(args);
    case "list_council_runs":
      return structured(await listRunsAndOrphans());
    case "prune_orphan_worktree":
      return pruneOrphanWorktree(args);

    default:
      return { text: `Unknown tool: ${name}`, isError: true };
  }
}
