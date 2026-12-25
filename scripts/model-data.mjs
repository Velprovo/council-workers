import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG_PATH } from "./config.mjs";
import { modelKey } from "./ranking.mjs";
import { currentRequestSignal } from "./subprocess.mjs";

const catalogPath = path.join(path.dirname(CONFIG_PATH), "aa-catalog.json");
const historyPath = path.join(path.dirname(CONFIG_PATH), "model-outcomes.json");
const apiKey = () => process.env.AA_API_KEY?.trim() || process.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim();
const bounded = (v, max) => Number.isFinite(v) && v >= 0 && v <= max ? v : null;

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function read(file) {
  if (fs.statSync(file).size > 3_000_000) throw Error("Local model data too large");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function catalogModel(row) {
  if (typeof row.slug !== "string" || !/^[a-zA-Z0-9._-]{1,160}$/.test(row.slug) ||
      typeof row.name !== "string" || !row.name.trim() || row.name.length > 200) throw Error("AA 模型数据格式异常");
  return { slug: row.slug, name: row.name, score: bounded(row.score, 100), usd: bounded(row.usd, 1e6) };
}

export async function syncCatalog(request = fetch) {
  const key = apiKey();
  if (!key) throw Error("请设置 AA_API_KEY 并重启宿主");
  const parent = currentRequestSignal();
  const deadline = AbortSignal.timeout(20000);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  const seen = new Set();
  const models = [];
  let version;
  for (let page = 1; ; page++) {
    if (page > 25) throw Error("AA 页数超过限制，已保留原快照");
    let payload;
    try {
      const res = await request("https://artificialanalysis.ai/api/v2/language/models/free?page=" + page, {
        headers: { "x-api-key": key }, signal, redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel();
        payload = { errorStatus: res.status };
      } else payload = await res.json();
    } catch {
      parent?.throwIfAborted();
      throw Error(deadline.aborted ? "AA 请求超时" : "AA 请求失败或响应格式异常");
    }
    if (payload?.errorStatus) throw Error([401, 403].includes(payload.errorStatus) ? "AA 密钥或权限无效" :
      payload.errorStatus === 429 ? "AA 请求已限流，请稍后再试" : "AA 服务不可用");
    const meta = payload?.pagination;
    if (!Array.isArray(payload?.data) || !payload.data.length || payload.data.length > 500 ||
        meta?.page !== page || typeof meta.has_more !== "boolean" ||
        (meta.total_pages !== undefined && (meta.total_pages < page || (page < meta.total_pages) !== meta.has_more)) ||
        !Number.isFinite(payload.intelligence_index_version) || (page > 1 && version !== payload.intelligence_index_version)) {
      throw Error("AA 分页或指数版本不一致，已保留原快照");
    }
    version = payload.intelligence_index_version;
    for (const item of payload.data) {
      const row = catalogModel({ slug: item?.slug, name: item?.name,
        score: item?.evaluations?.artificial_analysis_intelligence_index,
        usd: item?.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost });
      if (seen.has(row.slug)) throw Error("AA 模型标识重复，已保留原快照");
      seen.add(row.slug);
      models.push(row);
    }
    if (!meta.has_more) break;
  }
  if (!models.some(m => m.score != null)) throw Error("AA 未提供有效评分，已保留原快照");
  signal.throwIfAborted();
  const catalog = { version, updated: new Date().toISOString(), models };
  if (Buffer.byteLength(JSON.stringify(catalog)) > 3_000_000) throw Error("AA 快照过大");
  write(catalogPath, catalog);
  return catalog;
}

const verdicts = ["passed", "reworked", "failed"];
function history() {
  let rows;
  try { rows = read(historyPath); } catch (err) {
    if (err.code === "ENOENT") return [];
    throw Error("无法读取验收历史，已保留原记录");
  }
  if (!Array.isArray(rows) || rows.length > 1200 || !rows.every(row =>
      typeof row?.id === "string" && /^[a-f0-9-]{36}$/.test(row.id) &&
      typeof row.key === "string" && /^(codebuddy|codex|dsh)\|[a-zA-Z0-9._:/@+-]{1,128}\|(low|medium|high)?$/.test(row.key) &&
      ["L0", "L1", "L2", "L3"].includes(row.tier) && bounded(row.duration_ms, 86400000) != null &&
      (row.result === null || verdicts.includes(row.result)))) throw Error("验收历史格式异常，已保留原记录");
  return rows;
}

// Serialize updates even when two MCP host processes share the same directory.
function updateHistory(fn) {
  const lock = historyPath + ".lock";
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const rows = history();
    fn(rows);
    write(historyPath, [...rows.filter(r => r.result).slice(-1000), ...rows.filter(r => !r.result).slice(-200)]);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export function issueReceipt(selection, identity, tier, duration_ms) {
  const key = modelKey(identity);
  if (selection.mode === "off" || !selection.models.some(m => modelKey(m) === key)) return;
  const id = randomUUID();
  updateHistory(rows => rows.push({ id, key, tier, duration_ms: Math.max(1, duration_ms), result: null }));
  return id;
}

export function recordOutcome(id, result) {
  if (!verdicts.includes(result)) throw Error("无效验收结果");
  updateHistory(rows => {
    const row = rows.find(r => r.id === id);
    if (!row || row.result) throw Error("验收凭据不存在、已过期或已使用");
    row.result = result;
  });
}

export function modelData() {
  let catalog;
  const warnings = [];
  try {
    const raw = read(catalogPath);
    if (!Number.isFinite(raw.version) || !Number.isFinite(Date.parse(raw.updated))) throw Error();
    catalog = { version: raw.version, updated: new Date(raw.updated).toISOString(), models: raw.models.map(catalogModel) };
  } catch (err) {
    if (err.code !== "ENOENT") warnings.push("AA 快照异常，请重新同步");
  }
  const stats = {};
  try {
    for (const row of history()) {
      if (!row.result) continue;
      const tiers = stats[row.key] ??= {};
      const item = tiers[row.tier] ??= { count: 0, passed: 0, reworked: 0, failed: 0, duration_ms: 0 };
      item.count++;
      item[row.result]++;
      item.duration_ms += row.duration_ms;
    }
  } catch (err) { warnings.push(err.message); }
  return { key_configured: Boolean(apiKey()), catalog, stats, warnings };
}
