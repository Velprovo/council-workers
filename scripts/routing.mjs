import { modelKey, rankModels } from "./ranking.mjs";
import { assessTask } from "./assessment.mjs";

export const WORKER_IDS = ["codebuddy", "codex", "dsh"];
export const TIERS = ["L1", "L2", "L3"];
const TIER_RANK = { L0: 0, L1: 1, L2: 2, L3: 3 };

function roster(members, mode, modelTier, reasoning) {
  const enabled = members.filter(member => member.enabled);
  const selected = mode === "skip" ? [] : mode === "light" ? enabled.slice(0, 1) : enabled;
  return selected.map(member => {
    if (member.provider === "antigravity" && modelTier) return { ...member, model: modelTier };
    if (member.provider === "codex" && reasoning !== undefined) return { ...member, reasoning_effort: reasoning };
    return member;
  });
}

// Decide once before starting a new job. A failed or resumed task must never be
// replayed on a different provider, where it could repeat edits or lose context.
export function resolveRoute(config, health, args, modelData = {}, projectPolicy = null) {
  const { tier: requestedTier, work_order_tier: override } = args;
  const { routing, worker, advisory, tribunal } = config;
  const auto = routing.mode === "auto";
  if (auto && !["L0", ...TIERS].includes(requestedTier)) throw new Error("Auto routing requires tier L0, L1, L2 or L3");
  if (override !== undefined && (!auto || !routing.allow_per_work_order_override || !TIERS.includes(override))) {
    throw new Error("Invalid or disabled work_order_tier");
  }
  const assessment = assessTask(routing, args);
  let tier = assessment?.effective_tier ?? requestedTier;
  let fast = assessment?.fast_path;
  const minTier = projectPolicy?.min_tier;
  if (auto && minTier && (TIER_RANK[minTier] ?? 0) > (TIER_RANK[tier] ?? 0)) {
    tier = minTier;
    fast = false;
    if (assessment) {
      assessment.effective_tier = minTier;
      assessment.fast_path = false;
      assessment.project_min_tier = minTier;
    }
  }
  const policy = auto ? routing.tiers[fast ? "L1" : tier] : null;
  const workerTier = assessment?.local_tier === "L3" || minTier === "L3"
    ? "L3"
    : override && minTier && (TIER_RANK[minTier] ?? 0) > (TIER_RANK[override] ?? 0)
      ? minTier
      : override ?? tier;
  const job = auto ? routing.tiers[fast ? "L1" : workerTier] : null;
  const preferred = worker.default_worker;
  const requested = job && job.worker !== "default" ? job.worker : preferred;
  const candidates = auto ? [requested, preferred, ...WORKER_IDS] : [requested];
  const skipped = [];
  let selected;
  for (const id of new Set(candidates)) {
    if (!worker[id].enabled) skipped.push(`${id}: disabled`);
    else if (!health[id]?.ok) skipped.push(`${id}: ${health[id]?.status || "unavailable"}`);
    else {
      selected = id;
      break;
    }
  }
  if (!selected) throw new Error(`No eligible worker (${skipped.join(", ")})`);

  const workerArgs = {};
  const model = (selected === requested && job?.worker_model) || worker[selected].model;
  if (model) workerArgs.model = model;
  if (selected === "codex" && job) workerArgs.reasoning_effort = job.codex_reasoning;

  let selection;
  const settings = routing.selection;
  if (auto && settings && settings.mode !== "off") {
    const { winner, rows, minimum, billing } = rankModels(config, workerTier, modelData, health);
    const apply = settings.mode === "auto" && Boolean(winner);
    const baseline = modelKey({ worker: selected, model: workerArgs.model || "", effort: workerArgs.reasoning_effort });
    const prior = rows.find(row => row.key === baseline);
    selection = {
      mode: settings.mode, billing, minimum, applied: apply, baseline,
      reason: job.worker_model ? "pinned_model" : !winner ? "no_eligible_model" : apply ? "selected" : "suggestion_only",
      recommendation: winner ? {
        worker: winner.worker, model: winner.model, effort: winner.effort,
        score: winner.score, samples: winner.samples, cost: winner.cost, seconds: winner.seconds,
        utility: winner.utility, source: winner.source, position: winner.position,
        cost_source: billing === "subscription" ? "manual" : winner.usd_source,
      } : null,
      baseline_alternative: prior?.alternative, baseline_exclusion: prior?.blocked,
      exclusions: [...new Set(rows.map(row => row.blocked).filter(Boolean))],
      warnings: modelData.warnings ?? [],
    };
    if (apply) {
      selected = winner.worker;
      workerArgs.model = winner.model;
      if (selected === "codex") workerArgs.reasoning_effort = winner.effort;
      else delete workerArgs.reasoning_effort;
    }
    if (apply || prior) workerArgs.rating_tier = workerTier;
  }

  const advisors = fast ? [] : roster(advisory.members, policy?.advisory_mode, policy?.advisory_tier, policy?.codex_reasoning);
  const judges = fast ? [] : roster(tribunal.members, assessment?.high_risk ? "full" : policy?.tribunal_mode, policy?.tribunal_tier, policy?.codex_reasoning);
  if (!fast && !judges.length) throw new Error("No enabled tribunal judges");
  for (const member of [...advisors, ...judges]) {
    if (member.provider !== "antigravity" && !health[member.provider]?.ok) {
      throw new Error(`Panelist ${member.id} requires unavailable CLI ${member.provider}`);
    }
  }
  return {
    mode: routing.mode,
    git: health.git,
    tier: auto ? tier : null,
    worker_tier: auto ? workerTier : null,
    ...(assessment ? { assessment } : {}),
    ...(projectPolicy ? { project_policy: projectPolicy } : {}),
    ...(selection ? { selection } : {}),
    ...(fast ? { verification: "host_diff_and_local_check", execution: "single_worker" } : {}),
    requested_worker: requested,
    worker: selected,
    worker_tool: `run_${selected}_worker`,
    worker_args: workerArgs,
    fallback_reason: skipped.length ? skipped.join(", ") : null,
    advisory: { members: advisors },
    tribunal: { members: judges, max_rework_rounds: fast ? 0 : policy?.max_rework_rounds ?? tribunal.max_rework_rounds },
  };
}
