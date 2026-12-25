import { createRanking } from "../ui/src/ranking.js";
import { selectionDefaults } from "../scripts/ranking.mjs";
import { createDecisionPanel } from "../ui/src/decisions.js";
import { createConnections } from "../ui/src/connections.js";
import { createRunsPanel } from "../ui/src/runs.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { setImmediate as settle } from "node:timers/promises";

// Exercise the actual panel listeners. Only the SDK, DOM, clock and transport are simulated.
const source = fs.readFileSync(new URL("../ui/src/main.js", import.meta.url), "utf8")
  .replace(/^import[^;]+;/gm, "");

class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.value = "";
    this.style = {};
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.classList = { toggle() {} };
  }
  set innerHTML(_) { this.children = []; }
  get childElementCount() { return this.children.length; }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  querySelectorAll(selector) { return selector === ".seg-btn" ? this.children : []; }
  querySelector() { return this.children.find(child => child["aria-checked"] === "true"); }
  fire(name, value) {
    if (value !== undefined) this.value = value;
    this.listeners[name]();
  }
}

const member = { id: "a", name: "old", provider: "antigravity", enabled: true, model: "inherit", focus: "" };
const defaults = {
  advisory: { members: [member] },
  tribunal: { members: [{ ...member, id: "j" }], max_rework_rounds: 2 },
  worker: {
    default_worker: "codebuddy",
    codebuddy: { enabled: true, model: "cb", permission_mode: "plan", timeout_seconds: 60 },
    codex: { enabled: false, model: "", sandbox: "workspace-write", reasoning_effort: "", timeout_seconds: 60 },
    dsh: { enabled: true, model: "", permission_mode: "workspace-write", use_stored_auth: false, timeout_seconds: 60 },
  },
  routing: { selection: selectionDefaults, mode: "auto", l0_enabled: false, decision_enabled: false, allow_per_work_order_override: true, tiers: {
    L1: { advisory_mode: "full", advisory_tier: "flash", worker: "default", worker_model: "",
      codex_reasoning: "low", tribunal_mode: "light", tribunal_tier: "flash", max_rework_rounds: 1 },
  } },
};

defaults.routing.tiers.L2 = { ...defaults.routing.tiers.L1 };
defaults.routing.tiers.L3 = { ...defaults.routing.tiers.L1 };

function merge(current, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (Array.isArray(value) || typeof value !== "object") current[key] = value;
    else merge(current[key], value);
  }
}

async function panel(health, failInitialRead = false, decision = {}) {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  for (const routingMode of ["manual", "auto"]) {
    const btn = new Element("button");
    btn.dataset.routingMode = routingMode;
    get("routing-mode-group").appendChild(btn);
  }
  get("tri-rework").tagName = "INPUT";
  get("tri-rework").type = "number";
  for (const worker of ["codebuddy", "codex", "dsh"]) {
    const btn = new Element("button");
    btn.dataset.worker = worker;
    get("default-worker-group").appendChild(btn);
  }
  const document = { getElementById: get, createElement: tag => new Element(tag), querySelectorAll: () => [] };
  let saved = structuredClone(defaults);
  let timer;
  const calls = [];
  const app = {
    async connect() { if (!failInitialRead) app.ontoolresult({ structuredContent: { config: structuredClone(saved), decision } }); },
    getHostContext() {},
    async callServerTool({ name, arguments: args }) {
      if (name === "get_council_config") {
        if (failInitialRead) {
          failInitialRead = false;
          return { isError: true, structuredContent: { error: "invalid JSON" } };
        }
        return { structuredContent: { config: structuredClone(saved), decision } };
      }
      if (name === "get_model_data") return { structuredContent: { key_configured: false, stats: {} } };
      if (name === "check_workers_health") return { structuredContent: health };
      if (name === "test_worker_connection" || name === "test_decision_connection") {
        return new Promise(resolve => calls.push({
          name, args: structuredClone(args),
          reply: data => resolve({ isError: !data.ok, structuredContent: { provider: args.provider, ...data } }),
        }));
      }
      const patch = structuredClone(args.config);
      return new Promise(resolve => {
        calls.push({ name, patch, finish(error, backupPath) {
          if (error) return resolve({ isError: true, structuredContent: { error } });
          if (name === "reset_council_config") saved = structuredClone(defaults);
          else merge(saved, patch);
          resolve({ structuredContent: { ok: true, backupPath, config: structuredClone(saved) } });
        } });
      });
    },
  };
  vm.runInNewContext(source, {
    createRanking, createDecisionPanel, createConnections, createRunsPanel, App: class { constructor() { return app; } }, document, structuredClone,
    setTimeout(fn) { timer = fn; return fn; },
    clearTimeout(fn) { if (fn === timer) timer = null; },
  });
  await settle();
  return {
    get, calls, app, saved: () => saved,
    flush() { const fn = timer; timer = null; fn?.(); },
    row: stage => get(stage + "-list").children[0].children[0].children,
    tier: () => get("routing-auto-body").children[0].children[1].children,
  };
}

test("initial read errors allow a retry or a backed-up reset without autosaving defaults", async () => {
  const p = await panel(null, true);
  assert.match(p.get("error-banner").textContent, /invalid JSON/);
  assert.equal(p.get("btn-save").disabled, true);
  assert.equal(p.get("btn-reload").hidden, false);
  p.get("btn-save").fire("click");
  p.get("btn-reload").fire("click");
  await settle();
  assert.equal(p.calls.length, 0);
  assert.equal(p.get("btn-reload").hidden, true);
  assert.equal(p.get("btn-save").disabled, false);
  assert.equal(p.get("error-banner").hidden, true);
  assert.equal(p.row("advisory")[1].value, "old");

  const q = await panel(null, true);
  q.get("btn-reset").fire("click");
  await settle();
  q.calls[0].finish(null, "recovery.bak");
  await settle();
  assert.match(q.get("backup-info").textContent, /recovery\.bak/);
  assert.equal(q.get("btn-save").disabled, false);
  assert.equal(q.get("btn-reload").hidden, true);
});

test("ranking editor validates duplicate profiles and keeps a tier preview separate from saving", async () => {
  const p = await panel({ dsh: { ok: true } });
  const get = id => p.get("model-" + id);
  get("mode").fire("change", "suggest");
  get("add").fire("click");
  get("worker").fire("change", "dsh");
  get("id").value = "demo";
  get("score").value = "40";
  get("usd").value = "0.3";
  get("note").value = "<img>literal";
  get("apply").fire("click");
  assert.match(get("pick").textContent, /没有合适/);
  p.get("cb-perm").fire("change", "acceptEdits");
  assert.match(get("pick").textContent, /仅建议.*demo/);
  assert.equal(get("rows").children.length, 1);
  get("tier").fire("change", "L3");
  assert.match(get("pick").textContent, /没有合适/);
  p.flush();
  const save = p.calls.shift();
  assert.equal(save.patch.routing.selection.models[0].note, "<img>literal");
  assert.equal(save.patch.routing.selection.mode, "suggest");
  assert.equal(save.patch.routing.selection.minimum, undefined);
  save.finish();
  await settle();
  get("add").fire("click");
  get("worker").fire("change", "dsh");
  get("id").value = "demo";
  get("apply").fire("click");
  assert.match(get("message").textContent, /重复/);
  assert.equal(p.calls.length, 0);
});

test("decision controls persist separately, require saved opt-in and never test on refresh", async () => {
  const p = await panel(null, false, { key_configured: true, samples: 3, matches: 2, latest: {
    status: "compared", tier: "L1", requested_tier: "L2", local_tier: "L1", effective_tier: "L2", confidence: 0.9,
    risk: "low", execution: "precise", duration_ms: 130, checked_at: new Date().toISOString(),
  } });
  assert.equal(p.get("routing-calibration").hidden, false);
  assert.match(p.get("decision-summary").textContent, /3 次有效对照.*2 次/);
  assert.match(p.get("decision-summary").textContent, /主控 L2 → 本地建议 L1 → 实际 L2/);
  const testButton = p.get("decision-test");
  assert.equal(testButton.disabled, true);
  p.get("routing-l0").checked = true;
  p.get("routing-l0").fire("change");
  p.flush();
  assert.deepEqual(p.calls[0].patch, { routing: { l0_enabled: true } });
  p.calls[0].finish();
  await settle();
  p.get("routing-decision").checked = true;
  p.get("routing-decision").fire("change");
  assert.equal(testButton.disabled, true);
  p.flush();
  assert.deepEqual(p.calls[1].patch, { routing: { decision_enabled: true } });
  p.calls[1].finish();
  await settle();
  assert.equal(testButton.disabled, false);
  p.get("decision-refresh").fire("click");
  await settle();
  assert.equal(p.calls.length, 2);
  testButton.fire("click");
  testButton.fire("click");
  assert.equal(p.calls.length, 3);
  assert.equal(p.calls[2].name, "test_decision_connection");
  assert.deepEqual(p.calls[2].args, { confirm: true });
  p.calls[2].reply({ ok: true, status: "rate_limited" });
  await settle();
  assert.match(p.get("decision-feedback").textContent, /额度/);
  p.get("routing-mode-group").children[0].fire("click");
  assert.equal(p.get("routing-calibration").hidden, true);
});

test("the panel distinguishes missing CLIs, failed startup and unconfirmed login", async () => {
  const p = await panel({
    codebuddy: { ok: false, status: "missing" },
    codex: { ok: false, status: "auth_missing" },
    dsh: { ok: false, status: "startup_failed", version: "1.0", note: "headless failed" },
    git: { ok: true, status: "available" },
  });
  const badges = p.get("health-grid").children.map(row => row.children[1].textContent);
  assert.deepEqual(badges, ["未安装", "待认证", "启动失败"]);
  assert.match(p.get("git-status").textContent, /Git 可用/);
  p.row("advisory")[2].children[0].fire("change", "dsh");
  assert.equal(p.get("advisory-list").children[0].children[1].textContent, "headless failed");
});

test("only manual clicks test a connection and a model change invalidates an in-flight result", async () => {
  const p = await panel({ codex: { ok: true, status: "available", auth: "signed_in" } });
  const card = p.get("health-grid").children[1];
  const run = card.children[4].children[1];
  assert.equal(card.children[1].textContent, "已登录");
  assert.equal(p.calls.length, 0);
  run.fire("click");
  run.fire("click");
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].name, "test_worker_connection");
  assert.deepEqual(p.calls[0].args, { provider: "codex", confirm: true, expected_model: "" });
  p.get("cx-model").fire("change", "different");
  p.calls[0].reply({ ok: true, status: "connected", note: "old result" });
  await settle();
  assert.equal(run.disabled, true);
  assert.doesNotMatch(card.children[3].textContent, /old result/);
  p.flush();
  p.calls[1].finish();
  await settle();
  assert.equal(run.disabled, false);
  run.fire("click");
  assert.equal(p.calls[2].args.expected_model, "different");
  p.calls[2].reply({ ok: false, status: "auth_failed", note: "invalid" });
  await settle();
  assert.equal(card.children[1].textContent, "认证失败");
  run.fire("click");
  p.calls[3].reply({ ok: true, status: "connected", note: "ok" });
  await settle();
  assert.equal(card.children[1].textContent, "连接成功");
  p.get("btn-health").fire("click");
  await settle();
  assert.equal(p.calls.length, 4);
});

test("auth instructions use the official link and share the existing DSH toggle", async () => {
  const p = await panel({ dsh: { ok: false, status: "auth_missing" } });
  const card = p.get("health-grid").children[2];
  card.children[4].children[0].fire("click");
  assert.equal(p.get("auth-dsh").hidden, false);
  assert.equal(p.get("auth-codex").hidden, true);
  let url;
  p.app.openLink = async params => { url = params.url; return { isError: true }; };
  p.get("link-dsh").fire("click");
  await settle();
  assert.equal(url, "https://platform.deepseek.com/api_keys");
  assert.ok(p.get("auth-feedback").textContent.includes(url));
  p.get("auth-stored").checked = true;
  p.get("auth-stored").fire("change");
  assert.equal(p.get("dsh-stored-auth").checked, true);
  p.flush();
  assert.deepEqual(p.calls[0].patch, { worker: { dsh: { use_stored_auth: true } } });
  p.calls[0].finish();
  await settle();
  card.children[4].children[1].fire("click");
  assert.equal(p.calls[1].args.expected_stored_auth, true);
  p.calls[1].reply({ ok: true, status: "connected", note: "ok" });
  await settle();
  p.get("auth-close").fire("click");
  assert.equal(p.get("auth-guide").hidden, true);
});

test("successive autosaves keep member, judge and routing controls bound", async () => {
  const p = await panel();
  const name = p.row("advisory")[1];
  const enabled = p.row("tribunal")[0];
  const mode = p.tier()[0].children[0].children[1];
  for (const [value, selection, checked] of [["first", "light", false], ["second", "skip", true]]) {
    name.fire("input", value);
    mode.fire("change", selection);
    enabled.checked = checked;
    enabled.fire("change");
    p.flush();
    await settle();
    p.calls.at(-1).finish();
    await settle();
    assert.equal(p.saved().advisory.members[0].name, value);
    assert.equal(p.saved().tribunal.members[0].enabled, checked);
    assert.equal(p.saved().routing.tiers.L1.advisory_mode, selection);
  }
});

test("slow save, queued manual save and another edit persist the latest draft in order", async () => {
  const p = await panel();
  const name = p.row("advisory")[1];
  name.fire("input", "one");
  p.flush();
  await settle();
  name.fire("input", "two");
  p.get("btn-save").fire("click");
  name.fire("input", "three");
  p.flush();
  await settle();
  assert.equal(p.calls.length, 1);
  p.calls[0].finish();
  await settle();
  assert.equal(p.calls.length, 2);
  assert.doesNotMatch(p.get("save-status").textContent, /已保存/);
  assert.equal(p.calls[1].patch.advisory.members[0].name, "three");
  p.calls[1].finish();
  await settle();
  assert.equal(p.saved().advisory.members[0].name, "three");
  assert.match(p.get("save-status").textContent, /已保存/);
});

test("reset waits for an active save and cancels the debounce", async () => {
  const p = await panel();
  p.row("advisory")[1].fire("input", "one");
  p.flush();
  await settle();
  p.row("advisory")[1].fire("input", "two");
  p.get("btn-reset").fire("click");
  p.flush();
  await settle();
  assert.equal(p.calls.length, 1);
  p.calls[0].finish();
  await settle();
  assert.equal(p.calls[1].name, "reset_council_config");
  p.calls[1].finish();
  await settle();
  assert.deepEqual(p.saved(), defaults);
  assert.equal(p.row("advisory")[1].value, "old");
  assert.match(p.get("save-status").textContent, /已恢复默认/);
});

test("failed saves are retryable, and only edited fields reach the server", async () => {
  const p = await panel();
  p.get("tri-rework").fire("input", "0");
  p.flush();
  await settle();
  p.calls[0].finish("offline");
  await settle();
  assert.match(p.get("save-status").textContent, /保存失败/);
  p.saved().worker.codex.model = "updated elsewhere";
  p.get("btn-save").fire("click");
  await settle();
  assert.deepEqual(p.calls[1].patch, { tribunal: { max_rework_rounds: 0 } });
  p.calls[1].finish();
  await settle();
  assert.equal(p.saved().worker.codex.model, "updated elsewhere");
  assert.equal(p.saved().tribunal.max_rework_rounds, 0);
});

test("an undo and a late host result cannot be lost during autosave", async () => {
  const p = await panel();
  const name = p.row("advisory")[1];
  name.fire("input", "temporary");
  p.flush();
  await settle();
  name.fire("input", "old");
  p.app.ontoolresult({ structuredContent: { config: structuredClone(defaults) } });
  p.calls[0].finish();
  await settle();
  assert.match(p.get("save-status").textContent, /待保存/);
  p.flush();
  await settle();
  p.calls[1].finish();
  await settle();
  assert.equal(p.saved().advisory.members[0].name, "old");
  assert.equal(p.row("advisory")[1], name);
});

test("provider changes, disablement and follow-default model choices stay in sync", async () => {
  const p = await panel();
  p.row("advisory")[2].children[0].fire("change", "codex");
  const model = p.row("advisory")[3].children[0];
  assert.equal(model.list, "cx-model-list");
  model.fire("input", "custom-model");
  p.flush();
  await settle();
  p.calls[0].finish();
  await settle();
  const enabled = p.row("advisory")[0];
  enabled.checked = false;
  enabled.fire("change");
  p.get("default-worker-group").children[1].fire("click");
  assert.equal(p.tier()[2].children[1].list, "cx-model-list");
  assert.equal(p.get("cx-enabled").disabled, true);
  p.flush();
  await settle();
  p.calls[1].finish();
  await settle();
  assert.equal(p.saved().advisory.members[0].model, "custom-model");
  assert.equal(p.saved().advisory.members[0].enabled, false);
  assert.equal(p.saved().worker.default_worker, "codex");
  assert.equal(p.saved().worker.codex.enabled, true);
});
