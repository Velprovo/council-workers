import assert from "node:assert/strict";
import test from "node:test";
import { assessTask } from "../scripts/assessment.mjs";
import { compareDecision } from "../scripts/decisions.mjs";
import { resolveRoute } from "../scripts/routing.mjs";
import { withRequestSignal } from "../scripts/subprocess.mjs";

const profile = { kind: "copy", domain: "docs", scope: "single_file", contract: "none",
  risk: "none", evidence: "confirmed", verification: "local" };
const tier = { worker: "default", advisory_mode: "light", tribunal_mode: "light", max_rework_rounds: 1 };
const routing = { mode: "auto", l0_enabled: true, allow_per_work_order_override: true,
  tiers: { L1: { ...tier, codex_reasoning: "low" }, L2: tier, L3: { ...tier, codex_reasoning: "high" } } };
const members = [{ enabled: true, provider: "antigravity" }, { enabled: true, provider: "codex" }];
const config = { routing, worker: { default_worker: "codex", codex: { enabled: true } },
  advisory: { members }, tribunal: { members } };
const route = (facts, opts = {}) => resolveRoute(config, { codex: { ok: true } },
  { tier: "L1", task_profile: { ...profile, ...facts }, ...opts });

test("L0 is restricted to explicit, confirmed cases and never lowers stronger plans", () => {
  for (const facts of [{}, { kind: "format", domain: "ui" }, { kind: "hello_world", domain: "tooling" }]) {
    const plan = route(facts);
    assert.ok(plan.assessment.fast_path);
    assert.equal(plan.worker_args.reasoning_effort, "low");
    assert.equal(plan.tribunal.max_rework_rounds, 0);
  }
  for (const facts of [{ evidence: "unknown" }, { risk: "unknown" }, { verification: "integration" },
    { scope: "multiple_files" }, { domain: "backend" }, { kind: "constant" }, { contract: "internal" }]) {
    const plan = route(facts, { tier: "L0" });
    assert.notEqual(plan.tier, "L0");
    assert.ok(plan.tribunal.members.length);
  }
  assert.equal(route({ scope: "unknown" }).tier, "L1");
  assert.equal(route({ scope: "unknown" }).assessment.needs_review, true);
  assert.equal(route({}, { tier: "L3" }).tier, "L3");
  assert.equal(route({}, { work_order_tier: "L2" }).tier, "L1");
  assert.throws(() => route({}, { work_order_tier: "L0" }));
  assert.throws(() => route({}, { tier: "L0", task_profile: undefined }));
  assert.equal(route({}, { task_profile: undefined }).assessment, undefined);
});

test("sensitive one-line changes cannot take L0 or a lower-tier worker override", () => {
  for (const risk of ["firmware", "data_loss", "permissions", "payments", "concurrency", "other_high"]) {
    const plan = route({ risk }, { work_order_tier: "L1" });
    assert.equal(plan.tier, "L3");
    assert.equal(plan.worker_tier, "L3");
    assert.equal(plan.tribunal.members.length, 2);
    assert.equal(plan.worker_args.reasoning_effort, "high");
  }
  assert.equal(route({ scope: "cross_module" }).tier, "L3");
  assert.equal(route({ verification: "hardware" }).tier, "L3");
  assert.equal(route({ contract: "public" }).tier, "L3");
});

test("remote comparison tolerates faults, separates low confidence and propagates cancellation", async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  t.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  process.env.GEMINI_API_KEY = "test";
  const assessment = assessTask(routing, { tier: "L2", task_profile: profile });
  const run = (request, timeout) => compareDecision(profile, assessment, { request, timeout });
  const choice = choice => ({ type: "choice", choice, confidence: 0.55 });
  const valid = { tier: choice("L2"), risk: choice("low"), execution: choice("precise") };
  const low = await run(async () => Response.json({ answers: valid }));
  assert.equal(low.status, "low_confidence");
  assert.equal(low.needs_review, true);
  assert.equal(low.matches_controller, true);
  for (const invalid of [null, { ...valid, tier: choice("L9") }, { ...valid, risk: { ...choice("low"), confidence: 2 } }]) {
    assert.equal((await run(async () => Response.json({ answers: invalid }))).status, "invalid_response");
  }
  assert.equal((await run(async () => new Response("", { status: 403 }))).status, "auth_failed");
  assert.equal((await run(async () => { throw Error("private"); })).status, "network_error");
  const wait = (_, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("unexpected")), 250);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  assert.equal((await run(wait, 10)).status, "timeout");
  const abort = new AbortController();
  const call = withRequestSignal(abort.signal, () => run(wait));
  abort.abort();
  await assert.rejects(call, { name: "AbortError" });
});
