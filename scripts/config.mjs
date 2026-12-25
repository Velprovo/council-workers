import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeSelection, selectionDefaults } from "./ranking.mjs";
import { WORKER_IDS } from "./routing.mjs";
import { MAX_TIMEOUT_SEC } from "./subprocess.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const MIN_TIMEOUT_SEC = 30;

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
export const CONFIG_PATH = path.join(DATA_DIR, "council-config.json");

const MODEL_TIERS = ["inherit", "pro", "flash", "flash_lite"];
const PANEL_PROVIDERS = ["antigravity", "codex", "codebuddy", "dsh"];
export const EXTERNAL_PANEL_PROVIDERS = ["codex", "codebuddy", "dsh"];
export const CODEBUDDY_PERMS = ["bypass", "acceptEdits", "plan"];
export const CODEX_SANDBOXES = ["workspace-write", "read-only", "danger-full-access"];
export const CODEX_REASONING = ["", "low", "medium", "high", "xhigh", "max", "ultra"];
export const DSH_PERMS = ["workspace-write", "read-only", "full-access"];
const ROUTING_MODES = ["manual", "auto"];
const ROUTING_WORKERS = ["default", ...WORKER_IDS];
const ADVISORY_MODES = ["skip", "light", "full"];
const TRIBUNAL_MODES = ["light", "full"];

const DEFAULT_ROUTING = {
  mode: "manual",
  l0_enabled: false,
  decision_enabled: false,
  selection: selectionDefaults,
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
      permission_mode: "acceptEdits",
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

export const MODEL_PRESETS = {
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
    "deepseek-v4-pro",
    "glm-5.4",
    "glm-5.3",
    "glm-5.3-flash",
    "kimi-k3.2-flash",
    "kimi-k3.1-pro",
    "qwen4-max",
    "minimax-m4",
    "minimax-m4-highspeed",
    "hy4.1-flash",
    "deepseek-v3.2",
    "claude-sonnet-4-5",
  ],
  codex_models: [
    "",
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-5.4",
    "o3",
  ],
  dsh_models: [
    "",
    "deepseek-v4.1-flash",
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "deepseek-flash",
    "deepseek-reasoner",
    "deepseek-chat",
    "glm-5.4",
    "glm-5.3",
    "kimi-k3.2-flash",
    "qwen4-max",
    "minimax-m4",
  ],
};

export function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

export function pickEnum(val, allowed, fallback) {
  return typeof val === "string" && allowed.includes(val) ? val : fallback;
}

export function cleanString(val, fallback = "", maxLen = 128) {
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
    l0_enabled: r.l0_enabled === true,
    decision_enabled: r.decision_enabled === true,
    selection: normalizeSelection(r.selection),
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

  for (const [value, choices, field] of [
    [w.default_worker, WORKER_IDS, "worker.default_worker"],
    [cb.permission_mode, CODEBUDDY_PERMS, "worker.codebuddy.permission_mode"],
    [cx.sandbox, CODEX_SANDBOXES, "worker.codex.sandbox"],
    [dsh.permission_mode, DSH_PERMS, "worker.dsh.permission_mode"],
  ]) {
    if (value !== undefined && !choices.includes(value)) throw new Error(`Invalid ${field}`);
  }

  return {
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
}

function isConfigObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class InvalidConfigError extends Error {}

export function readSavedConfig() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return normalizeConfig(DEFAULT_CONFIG);
    throw err;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse diagnostics may contain fragments of the user's configuration.
    throw new InvalidConfigError("council-config.json 不是有效的 JSON，请修复文件或恢复默认配置。");
  }
  try {
    return normalizeConfig(mergeConfig(DEFAULT_CONFIG, raw));
  } catch (err) {
    throw new InvalidConfigError(`council-config.json 配置无效，${err.message}`);
  }
}

// Normalization supplies defaults, so apply it only after merging supplied fields.
// Members are ordered rosters. Replacing a roster preserves deletions and reordering.
function mergeConfig(current, patch, field = "config") {
  if (!isConfigObject(patch)) throw new Error(`${field} must be an object`);
  if (field === "config" && patch.version !== undefined && ![1, 2].includes(patch.version)) {
    throw new Error("Unsupported configuration version");
  }
  const merged = { ...current };
  for (const key of Object.keys(current)) {
    if (!Object.hasOwn(patch, key)) continue;
    const previous = current[key];
    const value = patch[key];
    const name = `${field}.${key}`;
    if (isConfigObject(previous)) {
      merged[key] = mergeConfig(previous, value, name);
    } else if (name === "config.routing.selection.models") {
      merged[key] = value;
    } else if (Array.isArray(previous)) {
      if (!Array.isArray(value) || value.length < 1 || value.length > 8 || !value.every(isConfigObject)) {
        throw new Error(`${name} must contain 1–8 member objects`);
      }
      for (const member of value) {
        if (member.enabled !== undefined && typeof member.enabled !== "boolean") {
          throw new Error(`${name} enabled must be a boolean`);
        }
        if (member.provider !== undefined && !PANEL_PROVIDERS.includes(member.provider)) {
          throw new Error(`${name} contains an invalid provider`);
        }
      }
      merged[key] = value;
    } else if (typeof previous !== typeof value) {
      throw new Error(`${name} must be a ${typeof previous}`);
    } else {
      merged[key] = value;
    }
  }
  // Let normalizeConfig migrate a v1 roster explicitly supplied by an older client.
  if (current.members && !Object.hasOwn(patch, "members") && (patch.roles || patch.model)) {
    if (patch.roles !== undefined && (!isConfigObject(patch.roles) ||
        Object.values(patch.roles).some(value => typeof value !== "boolean"))) {
      throw new Error(`${field}.roles must contain boolean values`);
    }
    delete merged.members;
    merged.roles = patch.roles;
    merged.model = patch.model;
  }
  return merged;
}

function saveConfig(nextRaw) {
  const normalized = normalizeConfig(nextRaw);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmpPath = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  // Only clean up files we created, even if replacement fails with EEXIST.
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, CONFIG_PATH);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return normalized;
}

function formatMembersBrief(members) {
  const enabled = members.filter((m) => m.enabled);
  if (enabled.length === 0) return "(无启用角色)";
  return enabled
    .map((m) => `${m.name}[${m.provider}${m.model ? `:${m.model}` : ""}]`)
    .join("、");
}

export function formatConfigSummary(cfg) {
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

export function updateConfig(patch) {
  // Never overwrite a file that failed to load with fallback defaults.
  const current = readSavedConfig();
  const merged = mergeConfig(current, patch);
  const selected = merged.worker.default_worker;
  // Selecting a new default also enables it unless the patch explicitly opts out.
  if (selected !== current.worker.default_worker && WORKER_IDS.includes(selected) &&
      patch.worker[selected]?.enabled === undefined) {
    merged.worker[selected] = { ...merged.worker[selected], enabled: true };
  }
  return saveConfig(merged);
}

export function resetConfig() {
  let backupPath;
  try {
    readSavedConfig();
  } catch (err) {
    if (!(err instanceof InvalidConfigError)) throw err;
    backupPath = `${CONFIG_PATH}.${randomUUID()}.bak`;
    fs.copyFileSync(CONFIG_PATH, backupPath, fs.constants.COPYFILE_EXCL);
  }
  return { config: saveConfig(DEFAULT_CONFIG), backupPath };
}
