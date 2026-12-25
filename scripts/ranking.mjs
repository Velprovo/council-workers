// Shared by the server and the panel. No I/O and no model aliases inferred from names.
export const selectionDefaults = {
  mode: "off", billing: "api", minimum: { L1: 15, L2: 30, L3: 45 }, models: [],
};
export const modelKey = m => [m.worker, m.model, m.effort || ""].join("|");
const validNumber = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
const boundedText = (s, max) => typeof s === "string" && s.length <= max && !/[\x00-\x1f]/.test(s);

export function normalizeSelection(raw = selectionDefaults) {
  const { mode, billing, minimum, models } = raw;
  if (!["off", "suggest", "auto"].includes(mode) || !["api", "subscription"].includes(billing) ||
      !["L1", "L2", "L3"].every(t => validNumber(minimum?.[t], 100)) ||
      minimum.L1 > minimum.L2 || minimum.L2 > minimum.L3 ||
      !Array.isArray(models) || models.length > 64) throw Error("选型模式、候选数量或各档最低分无效");
  const seen = new Set();
  const normalized = models.map(m => {
    if (!m || !["codex", "codebuddy", "dsh"].includes(m.worker) ||
        typeof m.model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,127}$/.test(m.model) ||
        !(m.worker === "codex" ? ["", "low", "medium", "high", "xhigh", "max", "ultra"] : [""]).includes(m.effort ?? "") ||
        (m.enabled !== undefined && typeof m.enabled !== "boolean") ||
        !boundedText(m.note ?? "", 180) || !boundedText(m.strengths ?? "", 80) ||
        !boundedText(m.slug ?? "", 160) || !/^[a-zA-Z0-9._-]*$/.test(m.slug ?? "")) {
      throw Error("候选模型 ID、推理档位或点评无效");
    }
    if (seen.has(modelKey(m))) throw Error("同一力工、模型和推理档位不能重复");
    seen.add(modelKey(m));
    const row = { worker: m.worker, model: m.model, effort: m.effort ?? "", enabled: m.enabled !== false,
      slug: m.slug ?? "", strengths: m.strengths ?? "", note: m.note ?? "" };
    for (const [key, max] of Object.entries({ score: 100, usd: 1000000, seconds: 604800, quota: 100, remaining: 100 })) {
      if (m[key] != null && (!validNumber(m[key], max) || (key === "seconds" && !m[key]))) throw Error("候选模型数值无效 " + key);
      row[key] = m[key] ?? null;
    }
    return row;
  });
  return { mode, billing, minimum: { L1: minimum.L1, L2: minimum.L2, L3: minimum.L3 }, models: normalized };
}

const rounded = n => Math.round(n * 100) / 100;
const priority = { L0: 0.3, L1: 0.4, L2: 0.7, L3: 0.9 };
export function rankModels(config, tier, data = {}, health) {
  const selection = config.routing.selection;
  const job = config.routing.tiers[tier === "L0" ? "L1" : tier];
  const minimum = selection.minimum[tier === "L0" ? "L1" : tier];
  const subscription = selection.billing === "subscription";
  const preferred = job.worker === "default" ? config.worker.default_worker : job.worker;
  const defaults = config.worker[preferred];
  const readOnly = ["plan", "read-only"].includes(defaults.permission_mode ?? defaults.sandbox);
  const aa = new Map(data.catalog?.models?.map(m => [m.slug, m]));
  const rows = selection.models.map(m => {
    const key = modelKey(m);
    const benchmark = aa.get(m.slug);
    const base = m.score ?? benchmark?.score ?? null;
    const stats = data.stats?.[key]?.[tier];
    const samples = stats?.count ?? 0;
    const internal = samples ? (stats.passed + stats.reworked * 0.6) * 100 / samples : null;
    // Keep a prior equivalent to eight outcomes. Bound the correction because
    // benchmark indices and local acceptance rates have different scales.
    const correction = samples ? Math.min(15, Math.max(-15, (internal - 75) * samples / (samples + 8))) : 0;
    const score = base == null ? null : rounded(Math.min(100, Math.max(0, base + correction)));
    const usd = m.usd ?? benchmark?.usd ?? null;
    const cost = subscription ? m.quota : usd;
    const seconds = samples ? rounded(stats.duration_ms / samples / 1000) : m.seconds;
    const provider = config.worker[m.worker];
    const permission = provider.permission_mode ?? provider.sandbox;
    const blocked = !m.enabled ? "已停用" : !provider.enabled ? "力工未启用" :
      health && !health[m.worker]?.ok ? "力工不可用" :
      job.worker_model ? "已指定模型" :
      job.worker !== "default" && job.worker !== m.worker ? "已指定其他力工" :
      readOnly ? "原力工为只读" :
      ["plan", "read-only"].includes(permission) ? "仅可读" :
      m.worker !== preferred &&
        ["bypass", "danger-full-access", "full-access"].includes(permission) ? "禁止跨引擎切到高权限" :
      score == null ? "缺少评分" : score < minimum ? "低于最低分" :
      cost == null ? (subscription ? "缺少额度消耗" : "缺少单任务成本") :
      subscription && m.remaining == null ? "剩余额度未知" :
      subscription && (m.remaining === 0 || m.remaining < cost) ? "订阅额度不足" : null;
    return { ...m, key, base, score, samples, aa_score: benchmark?.score ?? null, aa_cost: benchmark?.usd ?? null,
      usd_source: m.usd != null ? "manual" : benchmark?.usd != null ? "aa" : null, internal: samples ? rounded(internal) : null,
      passed: stats?.passed ?? 0, reworked: stats?.reworked ?? 0, cost, usd, seconds,
      source: m.score != null ? "manual" : benchmark?.score != null ? "aa" : null, blocked };
  });
  const eligible = rows.filter(r => !r.blocked);
  const cheapest = Math.min(...eligible.map(r => r.cost));
  const fastest = Math.min(...eligible.map(r => r.seconds ?? Infinity));
  const weight = priority[tier];
  const highest = Math.max(...eligible.map(r => r.score));
  for (const row of eligible) {
    row.position = [];
    if (eligible.length > 1) {
      if (row.score === highest && eligible.some(r => r.score < highest)) row.position.push("同档校准分最高");
      if (row.cost === cheapest && eligible.some(r => r.cost > cheapest)) row.position.push(subscription ? "额度消耗最低" : "单任务成本最低");
      if (row.seconds === fastest && eligible.some(r => r.seconds > fastest)) row.position.push("已知耗时最短");
    }
    const economy = row.cost === 0 ? 1 : cheapest / row.cost;
    const speed = row.seconds == null || row.seconds <= 0 ? 0 : fastest / row.seconds;
    row.utility = rounded(weight * row.score + (1 - weight) * (85 * economy + 15 * speed));
  }
  rows.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked) ||
    (b.utility ?? 0) - (a.utility ?? 0) || (b.score ?? -1) - (a.score ?? -1) ||
    a.cost - b.cost || (a.seconds ?? Infinity) - (b.seconds ?? Infinity) || a.key.localeCompare(b.key));
  for (const row of rows) {
    if (row.blocked) continue;
    const better = rows.find(other => !other.blocked && other.score >= row.score && other.cost <= row.cost &&
      (row.seconds == null ? other.seconds == null : other.seconds != null && other.seconds <= row.seconds) &&
      (other.score > row.score || other.cost < row.cost || other.seconds < row.seconds));
    if (better) row.alternative = better.key;
  }
  const winner = rows.find(r => !r.blocked && !r.alternative);
  return { tier, minimum, billing: selection.billing, rows, winner };
}
