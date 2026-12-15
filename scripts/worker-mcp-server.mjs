#!/usr/bin/env node
/**
 * Council Workers MCP Bridge Server (Zero external dependencies)
 *
 * Exposes:
 *   - Headless CLI coding workers (Tencent CodeBuddy, OpenAI Codex CLI, DeepSeek DSH)
 *   - Read-only cross-model council/tribunal panelist runner (run_council_panelist)
 *   - Git worktree isolation & diff inspection utilities
 *   - Persistent per-role & worker configuration (council-config.json, v2 with v1 migration)
 *   - Native Antigravity MCP App visual configuration panel (ui://council-workers/config.html)
 *
 * Protocol: newline-delimited JSON-RPC 2.0 (or Content-Length framed) over stdin/stdout.
 * Diagnostics MUST only go to stderr, never stdout.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SERVER_INFO = {
  name: "council-workers-bridge",
  version: "2.2.0",
};

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SEC = 600;
const DEFAULT_PANELIST_TIMEOUT_SEC = 300;
const MAX_TIMEOUT_SEC = 1800;
const MIN_TIMEOUT_SEC = 30;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024; // 8 MB output cap per stream

const APP_URI = "ui://council-workers/config.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
const DEFAULT_APP_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "dist", "config.html");

// ---------------------------------------------------------------------------
// Configuration Persistence & Validation (v2 with automatic v1 migration)
// ---------------------------------------------------------------------------

function resolveDataDir() {
  for (const arg of process.argv.slice(2)) {
    const match = /^--data[-_]dir=(.+)$/i.exec(arg);
    if (match && match[1] && !match[1].includes("${")) {
      return path.resolve(match[1]);
    }
  }
  const envDir = process.env.COUNCIL_DATA_DIR;
  if (envDir && !envDir.includes("${")) {
    return path.resolve(envDir);
  }
  return PLUGIN_ROOT;
}

const DATA_DIR = resolveDataDir();
const CONFIG_PATH = path.join(DATA_DIR, "council-config.json");

const MODEL_TIERS = ["inherit", "pro", "flash", "flash_lite"];
const WORKER_IDS = ["codebuddy", "codex", "dsh"];
const PANEL_PROVIDERS = ["antigravity", "codex", "codebuddy", "dsh"];
const EXTERNAL_PANEL_PROVIDERS = ["codex", "codebuddy", "dsh"];
const CODEBUDDY_PERMS = ["bypass", "acceptEdits", "plan"];
const CODEX_SANDBOXES = ["workspace-write", "read-only", "danger-full-access"];
const CODEX_REASONING = ["", "low", "medium", "high"];
const DSH_PERMS = ["workspace-write", "read-only", "full-access"];
const ROUTING_MODES = ["manual", "auto"];
const ROUTING_WORKERS = ["default", "codebuddy", "codex", "dsh"];
const ADVISORY_MODES = ["skip", "light", "full"];
const TRIBUNAL_MODES = ["light", "full"];

const DEFAULT_ROUTING = {
  mode: "manual",
  allow_per_work_order_override: true,
  tiers: {
    L1: {
      advisory_mode: "light",
      advisory_tier: "flash",
      worker: "default",
      worker_model: "",
      codex_reasoning: "low",
      tribunal_mode: "light",
      tribunal_tier: "flash",
      max_rework_rounds: 1,
    },
    L2: {
      advisory_mode: "full",
      advisory_tier: "inherit",
      worker: "default",
      worker_model: "",
      codex_reasoning: "medium",
      tribunal_mode: "full",
      tribunal_tier: "inherit",
      max_rework_rounds: 2,
    },
    L3: {
      advisory_mode: "full",
      advisory_tier: "pro",
      worker: "default",
      worker_model: "",
      codex_reasoning: "high",
      tribunal_mode: "full",
      tribunal_tier: "pro",
      max_rework_rounds: 3,
    },
  },
};

const DEFAULT_ADVISORY_MEMBERS = [
  {
    id: "architect",
    name: "架构与接口参谋",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "设计模块划分、数据模型、接口契约（函数签名/API路径/类型），确保前后端/上下游无缝对接。",
  },
  {
    id: "edge_risk",
    name: "边界与风险参谋",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "识别边界条件、错误恢复、并发冲突、跨平台路径与安全风险，给出必须遵守的工程护栏。",
  },
  {
    id: "work_order",
    name: "工单拆解参谋",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "将实现工作拆分为按依赖排序、互不冲突的工单，明确文件归属与验收命令。",
  },
];

const DEFAULT_TRIBUNAL_MEMBERS = [
  {
    id: "quality",
    name: "一审：代码质量与正确性官",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "检查逻辑缺陷、边界与空值处理、异常吞没、重复代码、类型安全。",
  },
  {
    id: "spec_arch",
    name: "二审：架构与需求对齐官",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "逐条核对联合参谋 Spec：接口契约是否一致、各工单模块能否对接、是否越界修改他人文件。",
  },
  {
    id: "test_security",
    name: "三审：测试与安全验收官",
    enabled: true,
    provider: "antigravity",
    model: "inherit",
    focus: "核验单测/构建结果是否真实充分，检查命令注入、路径穿越、硬编码密钥、资源未释放等安全与回归风险。",
  },
];

const DEFAULT_CONFIG = {
  version: 2,
  routing: DEFAULT_ROUTING,
  advisory: {
    members: DEFAULT_ADVISORY_MEMBERS,
  },
  worker: {
    default_worker: "codebuddy",
    codebuddy: {
      enabled: true,
      model: "deepseek-v4.1-flash",
      permission_mode: "bypass",
      timeout_seconds: 600,
    },
    codex: {
      enabled: false,
      model: "",
      sandbox: "workspace-write",
      reasoning_effort: "",
      timeout_seconds: 600,
    },
    dsh: {
      enabled: true,
      model: "",
      permission_mode: "workspace-write",
      use_stored_auth: false,
      timeout_seconds: 600,
    },
  },
  tribunal: {
    max_rework_rounds: 2,
    members: DEFAULT_TRIBUNAL_MEMBERS,
  },
};

const MODEL_PRESETS = {
  panel_providers: [
    { value: "antigravity", label: "Gemini (Antigravity)" },
    { value: "codex", label: "ChatGPT / Codex CLI" },
    { value: "codebuddy", label: "CodeBuddy" },
    { value: "dsh", label: "DeepSeek DSH" },
  ],
  antigravity_tiers: [
    { value: "inherit", label: "跟随主对话模型 (inherit)" },
    { value: "pro", label: "高阶推理档 (pro)" },
    { value: "flash", label: "均衡快速档 (flash)" },
    { value: "flash_lite", label: "极速轻量档 (flash_lite)" },
  ],
  codebuddy_models: [
    "deepseek-v4.1-flash",
    "glm-5.3",
    "deepseek-v3.2",
    "claude-sonnet-4-5",
  ],
  codex_models: [
    "",
    "gpt-5.3-codex",
    "gpt-5.4",
    "o3",
  ],
  dsh_models: [
    "",
    "deepseek-reasoner",
    "deepseek-chat",
  ],
};

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function pickEnum(val, allowed, fallback) {
  return typeof val === "string" && allowed.includes(val) ? val : fallback;
}

function cleanString(val, fallback = "", maxLen = 128) {
  if (typeof val !== "string") return fallback;
  return val.trim().slice(0, maxLen);
}

function sanitizeMemberId(rawId, fallbackPrefix, index, usedIds) {
  let base = cleanString(rawId, "", 40)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) base = `${fallbackPrefix}_${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function normalizeMembers(rawMembers, defaults, fallbackPrefix) {
  const source = Array.isArray(rawMembers) && rawMembers.length > 0 ? rawMembers.slice(0, 8) : defaults;
  const usedIds = new Set();
  const result = [];

  for (let i = 0; i < source.length; i++) {
    const item = source[i] ?? {};
    const def = defaults.find((d) => d.id === item.id) ?? defaults[i] ?? {
      id: `${fallbackPrefix}_${i + 1}`,
      name: `角色 ${i + 1}`,
      enabled: true,
      provider: "antigravity",
      model: "inherit",
      focus: "",
    };

    const provider = pickEnum(item.provider, PANEL_PROVIDERS, def.provider || "antigravity");
    const model =
      provider === "antigravity"
        ? pickEnum(item.model, MODEL_TIERS, "inherit")
        : cleanString(item.model, "", 128);

    result.push({
      id: sanitizeMemberId(item.id, fallbackPrefix, i, usedIds),
      name: cleanString(item.name, def.name, 64) || def.name,
      enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
      provider,
      model,
      focus: cleanString(item.focus, def.focus, 600),
    });
  }

  return result;
}

function migrateV1Members(section, defaults, keyMap) {
  const tier = pickEnum(section?.model, MODEL_TIERS, "inherit");
  const roles = section?.roles ?? {};
  return defaults.map((def) => ({
    ...def,
    enabled: roles[keyMap[def.id] ?? def.id] !== undefined ? Boolean(roles[keyMap[def.id] ?? def.id]) : true,
    provider: "antigravity",
    model: tier,
  }));
}

function normalizeRoutingTier(rawTier, defTier) {
  const t = rawTier ?? {};
  return {
    advisory_mode: pickEnum(t.advisory_mode, ADVISORY_MODES, defTier.advisory_mode),
    advisory_tier: pickEnum(t.advisory_tier, MODEL_TIERS, defTier.advisory_tier),
    worker: pickEnum(t.worker, ROUTING_WORKERS, defTier.worker),
    worker_model: cleanString(t.worker_model, defTier.worker_model, 128),
    codex_reasoning: pickEnum(t.codex_reasoning, CODEX_REASONING, defTier.codex_reasoning),
    tribunal_mode: pickEnum(t.tribunal_mode, TRIBUNAL_MODES, defTier.tribunal_mode),
    tribunal_tier: pickEnum(t.tribunal_tier, MODEL_TIERS, defTier.tribunal_tier),
    max_rework_rounds: clampInt(t.max_rework_rounds, 0, 5, defTier.max_rework_rounds),
  };
}

function normalizeRouting(rawRouting = {}) {
  const r = rawRouting ?? {};
  const tiers = r.tiers ?? {};
  return {
    mode: pickEnum(r.mode, ROUTING_MODES, DEFAULT_ROUTING.mode),
    allow_per_work_order_override:
      r.allow_per_work_order_override !== undefined
        ? Boolean(r.allow_per_work_order_override)
        : DEFAULT_ROUTING.allow_per_work_order_override,
    tiers: {
      L1: normalizeRoutingTier(tiers.L1, DEFAULT_ROUTING.tiers.L1),
      L2: normalizeRoutingTier(tiers.L2, DEFAULT_ROUTING.tiers.L2),
      L3: normalizeRoutingTier(tiers.L3, DEFAULT_ROUTING.tiers.L3),
    },
  };
}

function normalizeConfig(raw = {}) {
  const adv = raw?.advisory ?? {};
  const w = raw?.worker ?? {};
  const cb = w?.codebuddy ?? {};
  const cx = w?.codex ?? {};
  const dsh = w?.dsh ?? {};
  const tr = raw?.tribunal ?? {};

  const advMembersRaw = Array.isArray(adv.members)
    ? adv.members
    : adv.roles || adv.model
      ? migrateV1Members(adv, DEFAULT_ADVISORY_MEMBERS, {
          architect: "architect",
          edge_risk: "edge_risk",
          work_order: "work_order",
        })
      : DEFAULT_ADVISORY_MEMBERS;

  const trMembersRaw = Array.isArray(tr.members)
    ? tr.members
    : tr.roles || tr.model
      ? migrateV1Members(tr, DEFAULT_TRIBUNAL_MEMBERS, {
          quality: "quality",
          spec_arch: "spec_arch",
          test_security: "test_security",
        })
      : DEFAULT_TRIBUNAL_MEMBERS;

  const normalized = {
    version: 2,
    routing: normalizeRouting(raw?.routing),
    advisory: {
      members: normalizeMembers(advMembersRaw, DEFAULT_ADVISORY_MEMBERS, "advisor"),
    },
    worker: {
      default_worker: pickEnum(w.default_worker, WORKER_IDS, DEFAULT_CONFIG.worker.default_worker),
      codebuddy: {
        enabled: cb.enabled !== undefined ? Boolean(cb.enabled) : DEFAULT_CONFIG.worker.codebuddy.enabled,
        model: cleanString(cb.model, DEFAULT_CONFIG.worker.codebuddy.model) || DEFAULT_CONFIG.worker.codebuddy.model,
        permission_mode: pickEnum(cb.permission_mode, CODEBUDDY_PERMS, DEFAULT_CONFIG.worker.codebuddy.permission_mode),
        timeout_seconds: clampInt(cb.timeout_seconds, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, DEFAULT_CONFIG.worker.codebuddy.timeout_seconds),
      },
      codex: {
        enabled: cx.enabled !== undefined ? Boolean(cx.enabled) : DEFAULT_CONFIG.worker.codex.enabled,
        model: cleanString(cx.model, DEFAULT_CONFIG.worker.codex.model),
        sandbox: pickEnum(cx.sandbox, CODEX_SANDBOXES, DEFAULT_CONFIG.worker.codex.sandbox),
        reasoning_effort: pickEnum(cx.reasoning_effort, CODEX_REASONING, DEFAULT_CONFIG.worker.codex.reasoning_effort),
        timeout_seconds: clampInt(cx.timeout_seconds, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, DEFAULT_CONFIG.worker.codex.timeout_seconds),
      },
      dsh: {
        enabled: dsh.enabled !== undefined ? Boolean(dsh.enabled) : DEFAULT_CONFIG.worker.dsh.enabled,
        model: cleanString(dsh.model, DEFAULT_CONFIG.worker.dsh.model),
        permission_mode: pickEnum(dsh.permission_mode, DSH_PERMS, DEFAULT_CONFIG.worker.dsh.permission_mode),
        use_stored_auth: dsh.use_stored_auth !== undefined ? Boolean(dsh.use_stored_auth) : DEFAULT_CONFIG.worker.dsh.use_stored_auth,
        timeout_seconds: clampInt(dsh.timeout_seconds, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, DEFAULT_CONFIG.worker.dsh.timeout_seconds),
      },
    },
    tribunal: {
      max_rework_rounds: clampInt(tr.max_rework_rounds, 0, 5, DEFAULT_CONFIG.tribunal.max_rework_rounds),
      members: normalizeMembers(trMembersRaw, DEFAULT_TRIBUNAL_MEMBERS, "judge"),
    },
  };

  // Ensure the selected default worker is marked enabled
  const defWorker = normalized.worker.default_worker;
  if (normalized.worker[defWorker]) {
    normalized.worker[defWorker].enabled = true;
  }

  return normalized;
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      return normalizeConfig(raw);
    }
  } catch (err) {
    process.stderr.write(`[council-workers-bridge] Failed to read config (${CONFIG_PATH}): ${err.message}\n`);
  }
  return normalizeConfig(DEFAULT_CONFIG);
}

function saveConfig(nextRaw) {
  const normalized = normalizeConfig(nextRaw);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmpPath = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, CONFIG_PATH);
  return normalized;
}

function formatMembersBrief(members) {
  const enabled = members.filter((m) => m.enabled);
  if (enabled.length === 0) return "(无启用角色)";
  return enabled
    .map((m) => `${m.name}[${m.provider}${m.model ? `:${m.model}` : ""}]`)
    .join("、");
}

function formatConfigSummary(cfg) {
  const defW = cfg.worker.default_worker;
  const wCfg = cfg.worker[defW];
  const wModel = wCfg?.model || "(CLI 默认)";
  const enabledWorkers = WORKER_IDS.filter((id) => cfg.worker[id]?.enabled).join(", ");
  const routingLabel =
    cfg.routing?.mode === "auto"
      ? `主控官自适应 (auto${cfg.routing.allow_per_work_order_override ? ", 支持按子工单定级" : ""})`
      : "手动固定 (manual)";
  return [
    `Council Workers 当前配置 (${CONFIG_PATH}):`,
    `- 调度模式: ${routingLabel}`,
    `- 阶段 1 参谋团: ${formatMembersBrief(cfg.advisory.members)}`,
    `- 阶段 2 默认力工: ${defW} (模型: ${wModel}) | 已启用力工: ${enabledWorkers}`,
    `- 阶段 3 三堂会审 (最大返工 ${cfg.tribunal.max_rework_rounds} 轮): ${formatMembersBrief(cfg.tribunal.members)}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Process & Git Helpers
// ---------------------------------------------------------------------------

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

function resolveBinary(name) {
  if (process.platform !== "win32") return name;

  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, "pnpm", "bin", `${name}.cmd`));
    candidates.push(path.join(localAppData, "pnpm", "bin", `${name}.exe`));
    candidates.push(path.join(localAppData, "pnpm", `${name}.cmd`));
    candidates.push(path.join(localAppData, "pnpm", `${name}.exe`));
  }
  const appData = process.env.APPDATA;
  if (appData) {
    candidates.push(path.join(appData, "npm", `${name}.cmd`));
    candidates.push(path.join(appData, "npm", `${name}.exe`));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function runSubprocess({ bin, args = [], cwd, env, stdinText, timeoutSec = DEFAULT_TIMEOUT_SEC }) {
  return new Promise((resolve) => {
    const resolvedBin = resolveBinary(bin);
    const isWin = process.platform === "win32";
    const needsCmdWrapper = isWin && /\.(cmd|bat)$/i.test(resolvedBin);

    const command = needsCmdWrapper ? process.env.ComSpec || "cmd.exe" : resolvedBin;
    const spawnArgs = needsCmdWrapper
      ? ["/d", "/s", "/c", [quoteCmdArg(resolvedBin), ...args.map(quoteCmdArg)].join(" ")]
      : args;

    const child = spawn(command, spawnArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: needsCmdWrapper,
    });

    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;

    const effectiveTimeoutMs = Math.min(Math.max(Number(timeoutSec) || DEFAULT_TIMEOUT_SEC, 5), MAX_TIMEOUT_SEC) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore cleanup errors
      }
    }, effectiveTimeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length >= MAX_BUFFER_BYTES) {
        stdoutTruncated = true;
        return;
      }
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length >= MAX_BUFFER_BYTES) {
        stderrTruncated = true;
        return;
      }
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: `${stderr}\nSpawn error: ${err.message}`.trim(),
        timedOut,
        stdoutTruncated,
        stderrTruncated,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
        timedOut,
        stdoutTruncated,
        stderrTruncated,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

async function runGit(cwd, args, timeoutSec = 30) {
  return runSubprocess({ bin: "git", args, cwd, timeoutSec });
}

async function collectGitSummary(workdir, includeFullDiff = false, maxDiffChars = 24000) {
  const probe = await runGit(workdir, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.exitCode !== 0 || probe.stdout.trim() !== "true") {
    return { isGitRepo: false };
  }

  const [branchRes, statusRes, statRes, untrackedRes] = await Promise.all([
    runGit(workdir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(workdir, ["status", "--short"]),
    runGit(workdir, ["diff", "--stat"]),
    runGit(workdir, ["ls-files", "--others", "--exclude-standard"]),
  ]);

  const summary = {
    isGitRepo: true,
    branch: branchRes.stdout.trim(),
    statusShort: statusRes.stdout.trim(),
    diffStat: statRes.stdout.trim(),
    untrackedFiles: untrackedRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  };

  if (includeFullDiff) {
    const diffRes = await runGit(workdir, ["diff", "--no-color"]);
    const rawDiff = diffRes.stdout;
    if (rawDiff.length > maxDiffChars) {
      summary.diff = `${rawDiff.slice(0, maxDiffChars)}\n\n... [diff truncated at ${maxDiffChars} chars, total ${rawDiff.length} chars]`;
      summary.diffTruncated = true;
    } else {
      summary.diff = rawDiff;
      summary.diffTruncated = false;
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Worker Output Parsers
// ---------------------------------------------------------------------------

function parseDshJsonLines(stdout) {
  let sessionId = null;
  let finalText = null;
  let turnReason = null;
  const errors = [];
  const toolCalls = [];
  const textChunks = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.sessionId && !sessionId) sessionId = evt.sessionId;
      if (evt.type === "tool_call") {
        toolCalls.push({ tool: evt.tool, input: evt.input });
      } else if (evt.type === "text" && typeof evt.text === "string") {
        textChunks.push(evt.text);
      } else if (evt.type === "final") {
        if (evt.sessionId) sessionId = evt.sessionId;
        finalText = typeof evt.text === "string" ? evt.text : "";
        turnReason = evt.reason ?? null;
      } else if (evt.type === "error") {
        errors.push(evt.message || JSON.stringify(evt));
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  return {
    sessionId,
    finalText: finalText ?? (textChunks.length > 0 ? textChunks.join("\n") : null),
    turnReason,
    toolCallsCount: toolCalls.length,
    toolCallsPreview: toolCalls.slice(0, 30),
    errors,
  };
}

function parseCodeBuddyOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return { sessionId: null, finalText: "", rawParsed: null };

  try {
    const parsed = JSON.parse(trimmed);
    const text =
      parsed.result ??
      parsed.text ??
      parsed.message ??
      parsed.content ??
      (typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2));
    return {
      sessionId: parsed.session_id ?? parsed.sessionId ?? null,
      finalText: typeof text === "string" ? text : JSON.stringify(text, null, 2),
      rawParsed: parsed,
    };
  } catch {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        const text = parsed.result ?? parsed.text ?? parsed.message ?? null;
        if (text !== null) {
          return {
            sessionId: parsed.session_id ?? parsed.sessionId ?? null,
            finalText: typeof text === "string" ? text : JSON.stringify(text, null, 2),
            rawParsed: parsed,
          };
        }
      } catch {
        // continue
      }
    }
  }

  return { sessionId: null, finalText: trimmed, rawParsed: null };
}

function parseCodexJsonLines(stdout) {
  let threadId = null;
  let usage = null;
  const agentMessages = [];
  const toolCalls = [];
  const errors = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.thread_id && !threadId) threadId = evt.thread_id;
      if (evt.type === "thread.started" && evt.thread_id) {
        threadId = evt.thread_id;
      } else if (evt.type === "item.completed" && evt.item) {
        const item = evt.item;
        if (item.type === "agent_message" && typeof item.text === "string") {
          agentMessages.push(item.text);
        } else if (item.type === "command_execution" || item.type === "file_change" || item.type === "mcp_tool_call") {
          toolCalls.push({
            type: item.type,
            command: item.command,
            status: item.status,
            exit_code: item.exit_code,
          });
        }
      } else if (evt.type === "turn.completed" && evt.usage) {
        usage = evt.usage;
      } else if (evt.type === "turn.failed" || evt.type === "error") {
        errors.push(evt.error?.message || evt.message || JSON.stringify(evt));
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  const finalText =
    agentMessages.length > 0
      ? agentMessages[agentMessages.length - 1]
      : stdout.trim() || null;

  return {
    sessionId: threadId,
    finalText,
    toolCallsCount: toolCalls.length,
    toolCallsPreview: toolCalls.slice(0, 30),
    usage,
    errors,
  };
}

function tryExtractVerdictJson(text) {
  if (!text || typeof text !== "string") return null;
  const fenced = /```json\s*([\s\S]*?)```/i.exec(text);
  const candidates = [];
  if (fenced) candidates.push(fenced[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && (obj.verdict === "PASS" || obj.verdict === "REJECT")) {
        return obj;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function createDshStoredAuthPatchFile() {
  const tmpDir = path.join(os.tmpdir(), "council-workers-patches");
  fs.mkdirSync(tmpDir, { recursive: true });
  const patchPath = path.join(tmpDir, "dsh-restore-auth.yml");
  const content = [
    "- id: credentials",
    "  disabled: false",
    "- id: authorization",
    "  disabled: false",
    "- id: deepseek-account",
    "  disabled: false",
    "",
  ].join("\n");
  fs.writeFileSync(patchPath, content, "utf8");
  return patchPath;
}

// ---------------------------------------------------------------------------
// MCP App Resource & Tool Definitions
// ---------------------------------------------------------------------------

const APP_RESOURCE = {
  uri: APP_URI,
  name: "Council Workers 配置面板",
  description: "可视化配置 Council Workers 各阶段角色引擎、模型、默认力工与运行参数",
  mimeType: APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
};

const TOOLS = [
  {
    name: "open_council_config",
    title: "Council 配置面板",
    description:
      "Open the interactive Council Workers configuration UI panel (side pane or full page) where the user can visually configure per-role engines/models for Stage 1 advisors, Stage 2 workers (CodeBuddy, Codex, DSH), and Stage 3 tribunal judges.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Council 配置", hideFloatingComposer: true },
          { type: "global", title: "Council 配置" },
        ],
      },
    },
  },
  {
    name: "get_council_config",
    title: "读取 Council 配置",
    description:
      "Read the active persisted Council Workers configuration (per-member Stage 1 advisory roster, Stage 2 workers, and per-member Stage 3 tribunal roster). Always call this before starting a council-workflow run.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "save_council_config",
    title: "保存 Council 配置",
    description: "Validate and persist council-config.json (used by both the configuration UI and orchestrator when the user asks to update saved defaults).",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "object",
          description: "Complete Council Workers configuration object.",
        },
      },
      required: ["config"],
      additionalProperties: false,
    },
  },
  {
    name: "reset_council_config",
    title: "恢复默认配置",
    description: "Reset council-config.json to default settings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "check_workers_health",
    description:
      "Check whether CodeBuddy (codebuddy), OpenAI Codex CLI (codex), DeepSeek DSH (dsh), and Git are installed and runnable on this machine, plus credential hints (without leaking secrets).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "run_council_panelist",
    description:
      "Run an external CLI model (Codex / ChatGPT, CodeBuddy, or DeepSeek DSH) in STRICTLY READ-ONLY mode as a Stage 1 advisor or Stage 3 tribunal judge. Use this whenever a member in advisory.members or tribunal.members has provider 'codex', 'codebuddy', or 'dsh'.",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: ["advisory", "tribunal"],
          description: "Which council stage this panelist is participating in ('advisory' or 'tribunal').",
        },
        member_id: {
          type: "string",
          description: "Optional member ID from council-config.json (e.g. 'architect', 'quality') to automatically load its name, provider, model, and focus.",
        },
        provider: {
          type: "string",
          enum: EXTERNAL_PANEL_PROVIDERS,
          description: "Optional provider override ('codex', 'codebuddy', or 'dsh'). Defaults to the member's configured provider.",
        },
        model: {
          type: "string",
          description: "Optional model ID override. If omitted, uses the member's model or falls back to that CLI's configured model.",
        },
        reasoning_effort: {
          type: "string",
          enum: CODEX_REASONING,
          description: "Optional reasoning effort override for Codex panelists ('low', 'medium', 'high'). Defaults to worker.codex.reasoning_effort.",
        },
        workdir: {
          type: "string",
          description: "Absolute path to the repository or worktree for read-only codebase inspection.",
        },
        prompt: {
          type: "string",
          description: "Context and instructions for the advisor or judge (for tribunal, include the Stage 1 Spec, git diff, and test output).",
        },
        timeout_seconds: {
          type: "number",
          description: "Execution timeout in seconds (defaults to 300, max 1800).",
        },
      },
      required: ["stage", "workdir", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "create_worktree",
    description:
      "Create an isolated Git worktree and branch in the OS temp folder so workers can edit code concurrently without touching the main working tree or colliding with each other.",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: {
          type: "string",
          description: "Absolute path to the main Git repository root.",
        },
        worker_name: {
          type: "string",
          description: "Short identifier for the worker slice, e.g. 'codebuddy-task', 'codex-task', or 'dsh-backend'.",
        },
        base_ref: {
          type: "string",
          description: "Git ref to branch from (defaults to 'HEAD').",
        },
      },
      required: ["repo_dir", "worker_name"],
      additionalProperties: false,
    },
  },
  {
    name: "run_codebuddy_worker",
    description:
      "Dispatch a concrete coding/testing task to Tencent CodeBuddy Code CLI (codebuddy -p --output-format json) in a target directory or worktree. Uses model/permission/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where CodeBuddy should execute.",
        },
        task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional CodeBuddy model ID override. If omitted, reads worker.codebuddy.model from council-config.json.",
        },
        permission_mode: {
          type: "string",
          enum: CODEBUDDY_PERMS,
          description: "'bypass' passes -y for autonomous edits/commands; 'acceptEdits' auto-accepts edits; 'plan' is read-only. Defaults to council-config.json.",
        },
        session_id: {
          type: "string",
          description: "Optional CodeBuddy session ID to resume (--resume) for rework.",
        },
        continue_latest: {
          type: "boolean",
          description: "Pass -c to continue the most recent CodeBuddy session in workdir.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra directories CodeBuddy tools may access (--add-dir).",
        },
        timeout_seconds: {
          type: "number",
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "run_codex_worker",
    description:
      "Dispatch a concrete coding/testing task to OpenAI Codex CLI (codex exec --json) in a target directory or worktree. Uses model/sandbox/reasoning_effort/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where Codex should execute.",
        },
        task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional Codex model ID override (e.g. 'gpt-5.3-codex', 'o3'). If omitted, uses council-config.json (or Codex CLI default if empty).",
        },
        sandbox: {
          type: "string",
          enum: CODEX_SANDBOXES,
          description: "Codex sandbox policy ('workspace-write', 'read-only', 'danger-full-access'). Defaults to council-config.json.",
        },
        reasoning_effort: {
          type: "string",
          enum: CODEX_REASONING,
          description: "Optional reasoning effort override ('low', 'medium', 'high'). Defaults to council-config.json.",
        },
        session_id: {
          type: "string",
          description: "Optional Codex thread_id to resume (codex exec resume <session_id>) for rework.",
        },
        continue_latest: {
          type: "boolean",
          description: "Use codex exec resume --last to continue the latest Codex session in workdir.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra writable directories (--add-dir).",
        },
        timeout_seconds: {
          type: "number",
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "run_dsh_worker",
    description:
      "Dispatch a concrete coding/testing task to DeepSeek Harness (dsh --profile headless --json) in a target directory or worktree. Uses model/permission/use_stored_auth/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where DSH should execute.",
        },
        task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional DSH model override. If omitted, reads worker.dsh.model from council-config.json (or DSH CLI default if empty).",
        },
        permission_mode: {
          type: "string",
          enum: DSH_PERMS,
          description: "DSH sandbox permission mode (defaults to council-config.json).",
        },
        session_id: {
          type: "string",
          description: "Optional existing DSH session ID to resume when sending rework feedback.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra absolute writable directories.",
        },
        use_stored_auth: {
          type: "boolean",
          description: "Set true to load DSH GUI stored credentials instead of only DEEPSEEK_API_KEY env/.env (defaults to council-config.json).",
        },
        timeout_seconds: {
          type: "number",
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "inspect_worktree_diff",
    description:
      "Inspect git status, diff --stat, untracked files, and bounded full git diff for a worker directory/worktree so tribunal reviewers can audit changes.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the worker directory or git worktree.",
        },
        max_diff_chars: {
          type: "number",
          description: "Maximum characters of unified diff to return (defaults to 24000).",
        },
      },
      required: ["workdir"],
      additionalProperties: false,
    },
  },
  {
    name: "cleanup_worktree",
    description:
      "Remove a temporary Git worktree created by create_worktree after its changes have been merged or discarded.",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: {
          type: "string",
          description: "Absolute path to the main Git repository root.",
        },
        worktree_path: {
          type: "string",
          description: "Absolute path of the worktree to remove.",
        },
        branch_name: {
          type: "string",
          description: "Optional temporary branch name to delete (-D) after removing the worktree.",
        },
        force: {
          type: "boolean",
          description: "Pass --force to git worktree remove (defaults to false).",
        },
      },
      required: ["repo_dir", "worktree_path"],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Tool Handlers
// ---------------------------------------------------------------------------

async function collectWorkersHealth() {
  const [cbVer, codexVer, dshVer, gitVer] = await Promise.all([
    runSubprocess({ bin: "codebuddy", args: ["--version"], timeoutSec: 12 }),
    runSubprocess({ bin: "codex", args: ["--version"], timeoutSec: 12 }),
    runSubprocess({ bin: "dsh", args: ["--version"], timeoutSec: 12 }),
    runSubprocess({ bin: "git", args: ["--version"], timeoutSec: 12 }),
  ]);

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const dshEnvExists = fs.existsSync(path.join(dshHome, ".env"));
  const hasDeepSeekApiKeyEnv = Boolean(process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim());

  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const codexAuthExists = fs.existsSync(path.join(codexHome, "auth.json"));
  const hasOpenAiKeyEnv = Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim());

  return {
    checkedAt: new Date().toISOString(),
    codebuddy: {
      bin: resolveBinary("codebuddy"),
      ok: cbVer.exitCode === 0,
      version: cbVer.stdout.trim() || cbVer.stderr.trim(),
    },
    codex: {
      bin: resolveBinary("codex"),
      ok: codexVer.exitCode === 0,
      version: codexVer.stdout.trim() || codexVer.stderr.trim(),
      hasOpenAiKeyEnv,
      codexAuthFileExists: codexAuthExists,
      note:
        codexVer.exitCode !== 0
          ? "未检测到 codex CLI。可运行 npm i -g @openai/codex 并执行 codex login 后启用（参谋、力工、会审均可调度）。"
          : !hasOpenAiKeyEnv && !codexAuthExists
            ? "已检测到 codex CLI，未发现 ~/.codex/auth.json 或 OPENAI_API_KEY，请先执行 codex login。"
            : "Codex CLI 与凭据已就绪。",
    },
    dsh: {
      bin: resolveBinary("dsh"),
      ok: dshVer.exitCode === 0,
      version: dshVer.stdout.trim() || dshVer.stderr.trim(),
      hasDeepSeekApiKeyEnv,
      dshHomeEnvFileExists: dshEnvExists,
      note:
        dshVer.exitCode !== 0
          ? "未检测到 dsh CLI。"
          : !hasDeepSeekApiKeyEnv && !dshEnvExists
            ? "DSH headless 默认禁用桌面登录态，需配置 DEEPSEEK_API_KEY 或开启「使用桌面端登录态」。"
            : "DSH 凭据已就绪。",
    },
    git: {
      ok: gitVer.exitCode === 0,
      version: gitVer.stdout.trim() || gitVer.stderr.trim(),
    },
  };
}

function buildPanelistPrompt(stage, member, userPrompt) {
  const headerLines = [];
  if (member) {
    headerLines.push(`你的角色：【${member.name}】`);
    if (member.focus) {
      headerLines.push(`职责与关注点：${member.focus}`);
    }
  }
  headerLines.push("重要约束：你处于【只读评审/参谋模式】，严禁修改、创建或删除任何文件，也不要执行写入型命令。");
  if (stage === "tribunal") {
    headerLines.push(
      "反过度设计护栏：只报告真实、有代码依据的缺陷（逻辑 Bug、SPEC 契约/字段不一致、并发或失败回滚死角、越界改动禁止修改的文件/前端样式、安全或测试缺口）。严禁没病找病或提倡无根据的过度设计/重构；每条 blocker/major 逻辑缺陷必须写明具体的复现输入或触发条件，便于力工按“先红后绿”补单测并打最小补丁。",
    );
    headerLines.push(
      '请在回复末尾附上一个 ```json 代码块，严格包含以下字段：{"verdict":"PASS"|"REJECT","summary":"简明结论","issues":[{"worker":"codebuddy"|"codex"|"dsh"|"integration","severity":"blocker"|"major"|"minor","location":"文件路径与行号","description":"问题描述（含复现场景）","fix_suggestion":"最小修复与单测建议"}]}。存在 blocker 或影响正确性的 major 问题时，verdict 必须为 REJECT。',
    );
  }
  return `${headerLines.join("\n")}\n\n---\n\n${userPrompt}`;
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "open_council_config": {
      const config = loadConfig();
      const structured = {
        config,
        configPath: CONFIG_PATH,
        presets: MODEL_PRESETS,
        serverVersion: SERVER_INFO.version,
      };
      return {
        text: formatConfigSummary(config),
        structuredContent: structured,
        isError: false,
      };
    }

    case "get_council_config": {
      const config = loadConfig();
      const structured = {
        config,
        configPath: CONFIG_PATH,
        presets: MODEL_PRESETS,
      };
      return {
        text: JSON.stringify(structured, null, 2),
        structuredContent: structured,
        isError: false,
      };
    }

    case "save_council_config":
    case "app_save_council_config": {
      try {
        const saved = saveConfig(args.config ?? {});
        const structured = {
          ok: true,
          config: saved,
          configPath: CONFIG_PATH,
          savedAt: new Date().toISOString(),
        };
        return {
          text: JSON.stringify(structured, null, 2),
          structuredContent: structured,
          isError: false,
        };
      } catch (err) {
        return {
          text: `Failed to save config: ${err.message}`,
          structuredContent: { ok: false, error: err.message },
          isError: true,
        };
      }
    }

    case "reset_council_config":
    case "app_reset_council_config": {
      try {
        const saved = saveConfig(DEFAULT_CONFIG);
        const structured = {
          ok: true,
          config: saved,
          configPath: CONFIG_PATH,
          savedAt: new Date().toISOString(),
        };
        return {
          text: JSON.stringify(structured, null, 2),
          structuredContent: structured,
          isError: false,
        };
      } catch (err) {
        return {
          text: `Failed to reset config: ${err.message}`,
          structuredContent: { ok: false, error: err.message },
          isError: true,
        };
      }
    }

    case "check_workers_health": {
      const report = await collectWorkersHealth();
      return {
        text: JSON.stringify(report, null, 2),
        structuredContent: report,
        isError: false,
      };
    }

    case "run_council_panelist": {
      const stage = args.stage === "tribunal" ? "tribunal" : "advisory";
      const workdir = path.resolve(args.workdir);
      if (!fs.existsSync(workdir)) {
        return { text: `workdir does not exist: ${workdir}`, isError: true };
      }

      const fullCfg = loadConfig();
      const roster = stage === "tribunal" ? fullCfg.tribunal.members : fullCfg.advisory.members;
      const member = args.member_id ? roster.find((m) => m.id === args.member_id) : null;

      const provider = args.provider || member?.provider;
      if (!EXTERNAL_PANEL_PROVIDERS.includes(provider)) {
        return {
          text: `Invalid or non-external provider '${provider}'. run_council_panelist only runs external CLIs (${EXTERNAL_PANEL_PROVIDERS.join(", ")}); 'antigravity' members run via run_workflow / invoke_subagent.`,
          isError: true,
        };
      }

      const memberModel = member && member.provider === provider ? member.model : "";
      const fallbackModel = fullCfg.worker[provider]?.model || "";
      const model = cleanString(args.model, "") || cleanString(memberModel, "") || fallbackModel;
      const timeoutSec = args.timeout_seconds ?? DEFAULT_PANELIST_TIMEOUT_SEC;
      const fullPrompt = buildPanelistPrompt(stage, member, args.prompt);

      let res;
      let parsed;
      let effectiveReasoning = "";

      if (provider === "codex") {
        const codexCfg = fullCfg.worker.codex;
        effectiveReasoning =
          args.reasoning_effort !== undefined
            ? pickEnum(args.reasoning_effort, CODEX_REASONING, "")
            : codexCfg.reasoning_effort;
        const codexArgs = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"];
        if (model) codexArgs.push("--model", model);
        if (effectiveReasoning) {
          codexArgs.push("-c", `model_reasoning_effort="${effectiveReasoning}"`);
        }
        codexArgs.push("-");
        res = await runSubprocess({
          bin: "codex",
          args: codexArgs,
          cwd: workdir,
          stdinText: fullPrompt,
          timeoutSec,
        });
        parsed = parseCodexJsonLines(res.stdout);
      } else if (provider === "codebuddy") {
        const cbArgs = ["-p", "--output-format", "json", "--permission-mode", "plan"];
        if (model) cbArgs.push("--model", model);
        res = await runSubprocess({
          bin: "codebuddy",
          args: cbArgs,
          cwd: workdir,
          stdinText: fullPrompt,
          timeoutSec,
        });
        parsed = parseCodeBuddyOutput(res.stdout);
      } else {
        const dshCfg = fullCfg.worker.dsh;
        const dshArgs = [
          "--profile",
          "headless",
          "--json",
          "--permission-mode",
          "read-only",
          "--approval-policy",
          "never",
        ];
        if (model) dshArgs.push("--model", model);
        if (dshCfg.use_stored_auth) {
          dshArgs.push("--patch", createDshStoredAuthPatchFile());
        }
        res = await runSubprocess({
          bin: "dsh",
          args: dshArgs,
          cwd: workdir,
          stdinText: fullPrompt,
          timeoutSec,
        });
        parsed = parseDshJsonLines(res.stdout);
      }

      const parsedVerdict = stage === "tribunal" ? tryExtractVerdictJson(parsed.finalText) : null;
      const errors = parsed.errors ?? [];
      const output = {
        stage,
        member_id: member?.id ?? args.member_id ?? null,
        member_name: member?.name ?? `${provider} panelist`,
        provider,
        model: model || "(default)",
        ...(provider === "codex" && effectiveReasoning ? { reasoning_effort: effectiveReasoning } : {}),
        read_only: true,
        workdir,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        final_answer: parsed.finalText,
        ...(stage === "tribunal" ? { parsed_verdict: parsedVerdict } : {}),
        errors,
        stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
      };

      const failed = res.exitCode !== 0 || res.timedOut || errors.length > 0;
      return { text: JSON.stringify(output, null, 2), isError: failed };
    }

    case "create_worktree": {
      const repoDir = path.resolve(args.repo_dir);
      const safeName = String(args.worker_name).replace(/[^a-zA-Z0-9_-]/g, "-");
      const baseRef = args.base_ref || "HEAD";

      const headCheck = await runGit(repoDir, ["rev-parse", "--verify", baseRef]);
      if (headCheck.exitCode !== 0) {
        return {
          text: `Failed to resolve '${baseRef}' in '${repoDir}'. Ensure it is a Git repository with at least one commit.\n${headCheck.stderr}`,
          isError: true,
        };
      }

      const repoHash = crypto.createHash("sha1").update(repoDir).digest("hex").slice(0, 8);
      const stamp = Date.now().toString(36);
      const branchName = `council/${safeName}-${stamp}`;
      const worktreePath = path.join(os.tmpdir(), "council-worktrees", `${repoHash}-${safeName}-${stamp}`);
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

      const addRes = await runGit(repoDir, ["worktree", "add", "-b", branchName, worktreePath, baseRef], 60);
      if (addRes.exitCode !== 0) {
        return {
          text: `git worktree add failed:\n${addRes.stderr || addRes.stdout}`,
          isError: true,
        };
      }

      const gitDirRes = await runGit(repoDir, ["rev-parse", "--absolute-git-dir"]);
      return {
        text: JSON.stringify(
          {
            worktree_path: worktreePath,
            branch_name: branchName,
            base_commit: headCheck.stdout.trim(),
            main_git_dir: gitDirRes.stdout.trim(),
          },
          null,
          2,
        ),
        isError: false,
      };
    }

    case "run_codebuddy_worker": {
      const workdir = path.resolve(args.workdir);
      if (!fs.existsSync(workdir)) {
        return { text: `workdir does not exist: ${workdir}`, isError: true };
      }

      const cfg = loadConfig().worker.codebuddy;
      const cbArgs = ["-p", "--output-format", "json"];
      const perm = args.permission_mode || cfg.permission_mode || "bypass";
      if (perm === "bypass") {
        cbArgs.push("-y");
      } else {
        cbArgs.push("--permission-mode", perm);
      }

      const model = cleanString(args.model, "") || cfg.model;
      if (model) {
        cbArgs.push("--model", model);
      }
      if (args.session_id) {
        cbArgs.push("--resume", args.session_id);
      } else if (args.continue_latest) {
        cbArgs.push("-c");
      }
      if (Array.isArray(args.add_dirs)) {
        for (const dir of args.add_dirs) {
          cbArgs.push("--add-dir", path.resolve(dir));
        }
      }

      const res = await runSubprocess({
        bin: "codebuddy",
        args: cbArgs,
        cwd: workdir,
        stdinText: args.task,
        timeoutSec: args.timeout_seconds ?? cfg.timeout_seconds ?? DEFAULT_TIMEOUT_SEC,
      });

      const parsed = parseCodeBuddyOutput(res.stdout);
      const gitSummary = await collectGitSummary(workdir, false);

      const output = {
        worker: "codebuddy",
        model: model || "(default)",
        workdir,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        session_id: parsed.sessionId,
        final_answer: parsed.finalText,
        stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
        git: gitSummary,
      };

      const failed = res.exitCode !== 0 || res.timedOut;
      return { text: JSON.stringify(output, null, 2), isError: failed };
    }

    case "run_codex_worker": {
      const workdir = path.resolve(args.workdir);
      if (!fs.existsSync(workdir)) {
        return { text: `workdir does not exist: ${workdir}`, isError: true };
      }

      const cfg = loadConfig().worker.codex;
      const model = cleanString(args.model, "") || cfg.model;
      const sandbox = args.sandbox || cfg.sandbox || "workspace-write";
      const reasoning = args.reasoning_effort !== undefined ? args.reasoning_effort : cfg.reasoning_effort;

      const codexArgs = ["exec"];
      if (args.session_id) {
        codexArgs.push("resume", args.session_id);
      } else if (args.continue_latest) {
        codexArgs.push("resume", "--last");
      }

      codexArgs.push("--json", "--skip-git-repo-check", "--sandbox", sandbox);
      if (model) {
        codexArgs.push("--model", model);
      }
      if (reasoning) {
        codexArgs.push("-c", `model_reasoning_effort="${reasoning}"`);
      }
      if (Array.isArray(args.add_dirs)) {
        for (const dir of args.add_dirs) {
          codexArgs.push("--add-dir", path.resolve(dir));
        }
      }
      codexArgs.push("-");

      const res = await runSubprocess({
        bin: "codex",
        args: codexArgs,
        cwd: workdir,
        stdinText: args.task,
        timeoutSec: args.timeout_seconds ?? cfg.timeout_seconds ?? DEFAULT_TIMEOUT_SEC,
      });

      const parsed = parseCodexJsonLines(res.stdout);
      const gitSummary = await collectGitSummary(workdir, false);

      const output = {
        worker: "codex",
        model: model || "(default)",
        sandbox,
        workdir,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        session_id: parsed.sessionId,
        final_answer: parsed.finalText,
        tool_calls_count: parsed.toolCallsCount,
        tool_calls_preview: parsed.toolCallsPreview,
        usage: parsed.usage,
        errors: parsed.errors,
        stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
        git: gitSummary,
      };

      const failed = res.exitCode !== 0 || res.timedOut || parsed.errors.length > 0;
      return { text: JSON.stringify(output, null, 2), isError: failed };
    }

    case "run_dsh_worker": {
      const workdir = path.resolve(args.workdir);
      if (!fs.existsSync(workdir)) {
        return { text: `workdir does not exist: ${workdir}`, isError: true };
      }

      const cfg = loadConfig().worker.dsh;
      const permMode = args.permission_mode || cfg.permission_mode || "workspace-write";
      const model = cleanString(args.model, "") || cfg.model;
      const useStoredAuth = args.use_stored_auth !== undefined ? Boolean(args.use_stored_auth) : cfg.use_stored_auth;

      const dshArgs = [
        "--profile",
        "headless",
        "--json",
        "--permission-mode",
        permMode,
        "--approval-policy",
        "never",
      ];

      if (model) {
        dshArgs.push("--model", model);
      }
      if (args.session_id) {
        dshArgs.push("--session-id", args.session_id);
      }
      if (Array.isArray(args.add_dirs)) {
        for (const dir of args.add_dirs) {
          dshArgs.push("--add-dir", path.resolve(dir));
        }
      }
      if (useStoredAuth) {
        dshArgs.push("--patch", createDshStoredAuthPatchFile());
      }

      const res = await runSubprocess({
        bin: "dsh",
        args: dshArgs,
        cwd: workdir,
        stdinText: args.task,
        timeoutSec: args.timeout_seconds ?? cfg.timeout_seconds ?? DEFAULT_TIMEOUT_SEC,
      });

      const parsed = parseDshJsonLines(res.stdout);
      const gitSummary = await collectGitSummary(workdir, false);

      const output = {
        worker: "dsh",
        model: model || "(default)",
        workdir,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        session_id: parsed.sessionId,
        turn_reason: parsed.turnReason,
        final_answer: parsed.finalText,
        tool_calls_count: parsed.toolCallsCount,
        tool_calls_preview: parsed.toolCallsPreview,
        errors: parsed.errors,
        stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
        git: gitSummary,
      };

      const failed = res.exitCode !== 0 || res.timedOut || parsed.errors.length > 0;
      return { text: JSON.stringify(output, null, 2), isError: failed };
    }

    case "inspect_worktree_diff": {
      const workdir = path.resolve(args.workdir);
      if (!fs.existsSync(workdir)) {
        return { text: `workdir does not exist: ${workdir}`, isError: true };
      }
      const maxChars = Number(args.max_diff_chars) || 24000;
      const summary = await collectGitSummary(workdir, true, maxChars);
      return { text: JSON.stringify(summary, null, 2), isError: false };
    }

    case "cleanup_worktree": {
      const repoDir = path.resolve(args.repo_dir);
      const wtPath = path.resolve(args.worktree_path);
      const removeArgs = ["worktree", "remove"];
      if (args.force) removeArgs.push("--force");
      removeArgs.push(wtPath);

      const remRes = await runGit(repoDir, removeArgs, 30);
      if (remRes.exitCode !== 0) {
        return {
          text: `git worktree remove failed:\n${remRes.stderr || remRes.stdout}`,
          isError: true,
        };
      }

      let branchDeleted = null;
      if (args.branch_name) {
        const delRes = await runGit(repoDir, ["branch", "-D", args.branch_name], 15);
        branchDeleted = delRes.exitCode === 0 ? true : delRes.stderr.trim();
      }

      return {
        text: JSON.stringify({ removed: wtPath, branchDeleted }, null, 2),
        isError: false,
      };
    }

    default:
      return { text: `Unknown tool: ${name}`, isError: true };
  }
}

function readAppHtml() {
  const htmlPath = process.env.COUNCIL_APP_HTML || DEFAULT_APP_HTML_PATH;
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`MCP App HTML bundle not found at: ${htmlPath}`);
  }
  return fs.readFileSync(htmlPath, "utf8");
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 Loop
// ---------------------------------------------------------------------------

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendError(id, code, message, data) {
  sendJson({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      const protocolVersion = params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "ping") {
      if (!isNotification) sendJson({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === "resources/list") {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { resources: [APP_RESOURCE] },
      });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const html = readAppHtml();
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      });
      return;
    }

    if (method === "prompts/list") {
      sendJson({ jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      const result = await handleToolCall(toolName, toolArgs);
      const rpcResult = {
        content: [{ type: "text", text: result.text }],
        isError: Boolean(result.isError),
      };
      if (result.structuredContent !== undefined) {
        rpcResult.structuredContent = result.structuredContent;
      }
      sendJson({
        jsonrpc: "2.0",
        id,
        result: rpcResult,
      });
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || "Internal error");
    }
  }
}

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    process.exit(0);
  }
}

function dispatchMessage(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[council-workers-bridge] Invalid JSON message: ${err.message}\n`);
    return;
  }
  inFlight += 1;
  Promise.resolve(handleMessage(parsed)).finally(() => {
    inFlight -= 1;
    maybeExit();
  });
}

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
let buffer = Buffer.alloc(0);

function pumpMessages() {
  for (;;) {
    if (buffer.length === 0) return;

    const head = buffer.slice(0, Math.min(buffer.length, 32)).toString("latin1");
    if (/^content-length:/i.test(head)) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.slice(0, headerEnd).toString("latin1");
      const match = /content-length:\s*(\d+)/i.exec(header);
      const start = headerEnd + 4;
      if (!match) {
        buffer = buffer.slice(start);
        continue;
      }
      const length = Number(match[1]);
      if (buffer.length < start + length) return;
      const body = buffer.slice(start, start + length).toString("utf8");
      buffer = buffer.slice(start + length);
      dispatchMessage(body);
      continue;
    }

    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex < 0) {
      if (buffer.length > MAX_MESSAGE_BYTES) {
        process.stderr.write("[council-workers-bridge] Oversized unterminated message dropped\n");
        buffer = Buffer.alloc(0);
      }
      return;
    }
    const line = buffer.slice(0, newlineIndex).toString("utf8");
    buffer = buffer.slice(newlineIndex + 1);
    dispatchMessage(line);
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  pumpMessages();
});

process.stdin.on("end", () => {
  stdinClosed = true;
  maybeExit();
});
