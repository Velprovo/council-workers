import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelKey, normalizeSelection, rankModels, selectionDefaults } from "../scripts/ranking.mjs";
import { resolveRoute } from "../scripts/routing.mjs";

const low = { worker: "codex", model: "example", effort: "low", usd: 0.1, score: 35, seconds: 6 };
const high = { ...low, effort: "high", usd: 1, score: 60, seconds: 20 };
const health = { codex: { ok: true }, codebuddy: { ok: true }, dsh: { ok: false } };
function config(models = [high, low], options = {}) {
  const job = { worker: "default", codex_reasoning: "medium" };
  return {
    worker: { default_worker: "codebuddy", codebuddy: { enabled: true, model: "base" },
      codex: { enabled: true, sandbox: "workspace-write" }, dsh: { enabled: false } },
    routing: { mode: "auto", allow_per_work_order_override: true, l0_enabled: true,
      tiers: { L1: job, L2: job, L3: job },
      selection: normalizeSelection({ ...selectionDefaults, mode: "auto", models, ...options }) },
    advisory: { members: [] }, tribunal: { members: [{ provider: "antigravity", enabled: true }] },
  };
}

test("selection preserves pins, manual routing, review, permissions and worker health", () => {
  const cfg = config();
  const run = (tier = "L1", extra = {}) => resolveRoute(cfg, health, { tier, ...extra });
  assert.equal(run().worker, "codex");
  assert.deepEqual(run().worker_args, { model: "example", reasoning_effort: "low", rating_tier: "L1" });
  assert.equal(run("L3").worker_args.reasoning_effort, "high");
  assert.equal(run("L3").tribunal.members.length, 1);
  assert.equal(run("L3", { work_order_tier: "L1" }).worker_args.rating_tier, "L1");
  const profile = { kind: "copy", domain: "docs", scope: "single_file", contract: "none",
    risk: "none", evidence: "confirmed", verification: "local" };
  assert.equal(run("L1", { task_profile: profile }).worker_args.rating_tier, "L0");
  assert.equal(run("L1", { task_profile: { ...profile, risk: "payments" }, work_order_tier: "L1" }).worker_args.rating_tier, "L3");
  cfg.routing.selection.mode = "suggest";
  assert.equal(run().selection.recommendation.effort, "low");
  assert.deepEqual(run().worker_args, { model: "base" });
  cfg.routing.selection.mode = "auto";
  cfg.worker.codex.sandbox = "danger-full-access";
  assert.equal(run().worker, "codebuddy");
  cfg.worker.codex.sandbox = "read-only";
  assert.equal(run().worker, "codebuddy");
  cfg.worker.codex.sandbox = "workspace-write";
  cfg.worker.codex.enabled = false;
  assert.equal(run().selection.reason, "no_eligible_model");
  cfg.worker.codex.enabled = true;
  assert.equal(resolveRoute(cfg, { codebuddy: health.codebuddy }, { tier: "L1" }).worker, "codebuddy");
  cfg.routing.tiers.L1.worker = "codebuddy";
  assert.equal(run().worker, "codebuddy");
  cfg.routing.tiers.L1.worker_model = "pinned";
  assert.equal(run().worker_args.model, "pinned");
  cfg.routing.mode = "manual";
  assert.equal(run().selection, undefined);
  assert.equal(run().worker_args.model, "base");
});

test("dominance requires no tradeoff, respects missing prices and separates subscription quotas", () => {
  const a = { ...low, usd: 1, quota: 2, remaining: 5 };
  const b = { ...high, score: 36, usd: 0.5, seconds: 3, quota: 6, remaining: 4 };
  const cfg = config([a, b]);
  const board = () => rankModels(cfg, "L1");
  assert.equal(board().winner.key, modelKey(b));
  assert.equal(board().rows[1].alternative, modelKey(b));
  cfg.routing.selection.billing = "subscription";
  assert.equal(board().winner.key, modelKey(a));
  cfg.routing.selection.models[0].remaining = null;
  assert.equal(board().winner, undefined);
  assert.equal(rankModels(config([{ ...low, usd: null }]), "L1").winner, undefined);
  assert.equal(rankModels(config([{ ...low, usd: 0 }]), "L1").winner.cost, 0);
  const tradeoff = rankModels(config([a, { ...b, seconds: 15 }]), "L1");
  assert.ok(tradeoff.rows.every(row => !row.alternative));
  assert.throws(() => config([a, a]));
  for (const bad of [{ score: 101 }, { usd: -1 }, { worker: "dsh" }, { effort: "invented" }, { model: "--flag" }]) {
    assert.throws(() => config([{ ...low, ...bad }]));
  }
});

test("manual override beats AA slug and acceptance correction only touches the matching tier and effort", () => {
  const cfg = config([{ ...low, score: null, slug: "exact", usd: null }, { ...high, slug: "exact" }]);
  const data = { catalog: { models: [{ slug: "exact", score: 40, usd: 0.2 }] },
    stats: { [modelKey(low)]: { L2: { count: 8, passed: 0, reworked: 0, duration_ms: 80000 } } } };
  const row = (tier, i) => rankModels(cfg, tier, data).rows.find(m => m.effort === i);
  assert.equal(row("L1", "low").score, 40);
  assert.equal(row("L2", "low").score, 25);
  assert.equal(row("L2", "low").seconds, 10);
  assert.equal(row("L2", "low").blocked, "低于最低分");
  assert.equal(row("L2", "high").score, 60);
  assert.equal(row("L2", "high").cost, 1);
  assert.equal(row("L1", "low").cost, 0.2);
});

test("AA pagination, atomic rollback, key isolation and incomplete data", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.COUNCIL_DATA_DIR = root;
  process.env.AA_API_KEY = "fake-api-key";
  const { modelData, syncCatalog } = await import("../scripts/model-data.mjs");
  let calls = 0;
  const page = n => ({ intelligence_index_version: 5, pagination: { page: n, has_more: n === 1 },
    data: [{ slug: "mock-" + n, name: "Sample", evaluations: { artificial_analysis_intelligence_index: 39 },
      artificial_analysis_intelligence_index_cost: { total_cost: 1234, cost_per_task: { total_cost: n === 1 ? 0.5 : null } },
      unused: "never-store" }] });
  await syncCatalog(async (url, opts) => {
    calls++;
    assert.equal(url, "https://artificialanalysis.ai/api/v2/language/models/free?page=" + calls);
    assert.equal(opts.headers["x-api-key"], "fake-api-key");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.body, undefined);
    return Response.json(page(calls));
  });
  const before = modelData().catalog;
  assert.equal(before.models.length, 2);
  assert.equal(before.models[0].usd, 0.5);
  assert.equal(before.models[1].usd, null);
  await assert.rejects(syncCatalog(async url => url.endsWith("1") ? Response.json(page(1)) :
    new Response("fake-api-key", { status: 429 })), /限流/);
  await assert.rejects(syncCatalog(async () => Response.json(page(2))), /分页/);
  await assert.rejects(syncCatalog(async () => { throw Error("fake-api-key"); }), /AA 请求失败/);
  assert.deepEqual(modelData().catalog, before);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "aa-catalog.json"), "utf8"), /never-store|fake-api-key/);
});
