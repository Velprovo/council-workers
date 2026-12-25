import { createMessageReader } from "../scripts/stdio.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../scripts/worker-mcp-server.mjs", import.meta.url));
const stub = new URL("./fixtures/cli-stub.mjs", import.meta.url).href;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "council-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const env = {
    ...process.env, TMP: root, TEMP: root, TMPDIR: root, LOCALAPPDATA: root, APPDATA: root,
    AA_API_KEY: "", ARTIFICIAL_ANALYSIS_API_KEY: "", GEMINI_API_KEY: "", CODEBUDDY_API_KEY: "", CODEBUDDY_AUTH_TOKEN: "",
    CODEX_HOME: root, DSH_HOME: root, OPENAI_API_KEY: "", DEEPSEEK_API_KEY: "",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "empty.gitconfig"), LC_ALL: "C",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];

  function call(name, args, answer) {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    // A fresh process per request also verifies that worktree metadata survives restarts.
    const output = execFileSync(process.execPath, ["--import", stub, server, "--data-dir=" + root], {
      input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 30000,
      env: { ...env, TEST_ANSWER: answer }, maxBuffer: 16 * 1024 * 1024,
    });
    const response = JSON.parse(output);
    assert.ifError(response.error);
    const { isError, content } = response.result;
    const text = content[0].text;
    return { isError, text, data: text.startsWith("{") ? JSON.parse(text) : null };
  }

  function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trimEnd();
  }
  const repo = path.join(root, "repo");
  function create() {
    git(root, "init", "-q", "-b", "main", repo);
    fs.writeFileSync(path.join(repo, "tracked.txt"), "start\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "initial");
    const result = call("create_worktree", { repo_dir: repo, worker_name: "test" });
    assert.equal(result.isError, false, result.text);
    const { worktree_path: workdir, branch_name, base_commit } = result.data;
    assert.equal(path.dirname(path.dirname(workdir)), root);
    return { workdir, base_commit, cleanup: { repo_dir: repo, worktree_path: workdir, branch_name } };
  }
  return { root, repo, git, call, create, env };
}

test("framing handles split UTF-8, discards entire oversized inputs and recovers", () => {
  const messages = [], drops = [];
  const read = createMessageReader(s => messages.push(s), err => drops.push(err), 64);
  const frame = body => `Content-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/json\r\n\r\n${body}`;
  const large = "字".repeat(25);
  const input = Buffer.from(frame("评审") + large + "suffix\n" + frame(large + "\nping\n") + "ok\n" + frame("结束"));
  for (let i = 0; i < input.length; i++) read(input.subarray(i, i + 1));
  assert.deepEqual(messages, ["评审", "ok", "结束"]);
  assert.equal(drops.length, 2);
  assert.throws(() => read(Buffer.from("Content-Length: nope\r\n")), /Invalid Content-Length/);
});

test("the stdio server drains one-shot calls and never runs a tool notification", t => {
  const { root, env } = fixture(t);
  const ping = JSON.stringify({ jsonrpc: "2.0", id: "分帧", method: "ping" });
  const trigger = JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "reset_council_config" } });
  const output = execFileSync(process.execPath, ["--import", stub, server, "--data-dir=" + root], {
    env, input: trigger + "\n{bad\n" + `Content-Length: ${Buffer.byteLength(ping)}\r\n\r\n${ping}`,
    encoding: "utf8", timeout: 5000,
  });
  const data = output.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(data.length, 2);
  assert.equal(data[0].error.code, -32700);
  assert.equal(data[1].id, "分帧");
  assert.equal(fs.existsSync(path.join(root, "council-config.json")), false);
});

test("a connected host disconnect stops child processes and removes the DSH overlay", async t => {
  const { root, env } = fixture(t);
  const bridge = spawn(process.execPath, ["--import", stub, server, "--data-dir=" + root], {
    env, windowsHide: true, timeout: 15000,
  });
  const closed = once(bridge, "close");
  const send = msg => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const started = path.join(root, "started.json");
  send({ method: "notifications/initialized" });
  send({ id: 1, method: "tools/call", params: {
    name: "run_dsh_worker", arguments: { workdir: root, task: "fixture:slow", model: "demo" },
  } });
  const hasOverlay = () => fs.readdirSync(root).some(name => name.startsWith("council-dsh-"));
  try {
    for (let i = 0; i < 120 && !fs.existsSync(started); i++) await delay(50);
    assert.ok(fs.existsSync(started));
    assert.ok(hasOverlay());
  } finally {
    bridge.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0);
  }
  for (const pid of JSON.parse(fs.readFileSync(started, "utf8"))) {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  assert.equal(hasOverlay(), false);
});

test("an early answer followed by over 8 MiB of multibyte output is not a success", t => {
  const { root, call } = fixture(t);
  call("save_council_config", { config: { worker: { codex: { enabled: true } } } });
  const worker = call("run_codex_worker", { workdir: root, task: "fixture:oversized" });
  const advisor = call("run_council_panelist", {
    stage: "advisory", provider: "codex", workdir: root, prompt: "fixture:oversized",
  });
  for (const result of [worker, advisor]) {
    assert.equal(result.data.exitCode, 0);
    assert.equal(result.data.final_answer, "partial");
    assert.ok(result.isError);
    assert.match(result.data.errors.join(), /truncated/);
  }
});

test("new workers use limited defaults and explicit permissions survive unrelated saves", t => {
  const { root, call } = fixture(t);
  const run = options => call("run_codebuddy_worker", { workdir: root, task: "test", ...options });
  const flags = () => JSON.parse(run({}).data.final_answer).args;
  const initial = flags();
  assert.equal(initial[initial.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(!initial.includes("-y"));
  call("save_council_config", { config: { worker: { codebuddy: { permission_mode: "bypass" } } } });
  call("save_council_config", { config: { routing: { mode: "auto" } } });
  assert.ok(flags().includes("-y"));
  assert.equal(run({ permission_mode: "invalid" }).isError, true);
  assert.equal(run({ continue_latest: "false" }).isError, true);
  assert.equal(run({ add_dirs: [""] }).isError, true);
  assert.equal(run({ task: "  " }).isError, true);
  assert.equal(call("run_dsh_worker", { workdir: root, task: "test", use_stored_auth: "false" }).isError, true);
  assert.equal(call("run_council_panelist", { workdir: root, stage: "bad", provider: "codebuddy", prompt: "test" }).isError, true);
  assert.equal(call("reset_council_config", { config: {} }).isError, true);
  assert.ok(flags().includes("-y"));
  const disabled = call("save_council_config", { config: { worker: { codebuddy: { enabled: false } } } });
  assert.equal(disabled.data.config.worker.codebuddy.enabled, false);
  assert.equal(run({}).isError, true);
});

test("invalid on-disk permissions and broken JSON block dispatch until explicit recovery", t => {
  const { root, call } = fixture(t);
  const file = path.join(root, "council-config.json");
  for (const invalid of [
    { version: 3 },
    { worker: { dsh: { use_stored_auth: "false" } } },
    { worker: { codex: { sandbox: "unknown" } } },
    { tribunal: { members: [{ enabled: "false" }] } },
    { worker: { codebuddy: { permission_mode: "invalid" } } },
  ]) {
    assert.equal(call("save_council_config", { config: invalid }).isError, true);
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.equal(call("get_council_config", {}).isError, true);
    fs.unlinkSync(file);
  }
  const broken = '{"private-marker": ';
  fs.writeFileSync(file, broken);
  for (const [name, args] of [
    ["open_council_config", {}], ["get_council_config", {}], ["check_workers_health", {}],
    ["run_codebuddy_worker", { workdir: root, task: "test" }], ["resolve_council_route", {}],
    ["save_council_config", { config: {} }],
  ]) {
    const response = call(name, args);
    assert.equal(response.isError, true, name);
    assert.doesNotMatch(response.text, /private-marker/);
    assert.ok(!response.data?.config);
  }
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  const reset = call("reset_council_config", {});
  assert.equal(reset.isError, false);
  assert.equal(path.dirname(reset.data.backupPath), root);
  assert.equal(fs.readFileSync(reset.data.backupPath, "utf8"), broken);
  assert.equal(reset.data.config.worker.codebuddy.permission_mode, "acceptEdits");
  assert.equal(call("reset_council_config", {}).data.backupPath, undefined);
  assert.equal(call("get_council_config", {}).isError, false);
});

test("disabled workers and disabled or unknown panelists are not dispatched", t => {
  const { call, root } = fixture(t);
  const run = id => call("run_" + id + "_worker", { workdir: root, task: "fixture" });
  assert.match(run("codex").text, /disabled/i);
  call("save_council_config", { config: {
    worker: { default_worker: "codex", codebuddy: { enabled: false }, dsh: { enabled: false } },
    advisory: { members: [{ id: "off", provider: "codex", enabled: false }] },
  } });
  for (const id of ["codebuddy", "dsh"]) {
    const result = run(id);
    assert.equal(result.isError, true);
    assert.match(result.text, /disabled/i);
  }
  const args = { stage: "advisory", provider: "codex", workdir: root, prompt: "fixture" };
  for (const member_id of ["off", "missing"]) {
    assert.equal(call("run_council_panelist", { ...args, member_id }).isError, true);
  }
  assert.equal(call("run_council_panelist", { ...args, provider: "codebuddy" }).isError, false);
});

test("a zero exit code cannot hide a denied patch, a login prompt or an empty reply", t => {
  const { call, root } = fixture(t);
  call("save_council_config", { config: { worker: { codex: { enabled: true } } } });
  const patch = call("run_codex_worker", { workdir: root, task: "fixture:patch-denied" }, "Patch failed.");
  assert.equal(patch.data.exitCode, 0);
  assert.equal(patch.isError, true);
  assert.match(patch.data.errors.join(), /file change/i);
  assert.equal(patch.data.session_id, "fixture");
  const login = call("run_council_panelist", {
    stage: "advisory", provider: "codebuddy", workdir: root, prompt: "fixture:login",
  });
  assert.equal(login.data.exitCode, 0);
  assert.equal(login.isError, true);
  assert.match(login.data.errors.join(), /authentication required/i);
  const empty = call("run_codebuddy_worker", { workdir: root, task: "fixture:empty" });
  assert.equal(empty.isError, true);
  assert.match(empty.data.errors.join(), /empty/i);
});

test("opt-in L0 and advisory Decision 2 respect saved switches, overrides and privacy", t => {
  const { root, call, env } = fixture(t);
  const info = () => call("get_council_config", {}).data;
  const save = routing => call("save_council_config", { config: { routing } });
  const route = (tier, task_profile) => call("resolve_council_route", { tier, task_profile });
  const file = path.join(root, "decision-calls.jsonl");
  const profile = { kind: "copy", domain: "docs", scope: "single_file", contract: "none",
    risk: "none", evidence: "confirmed", verification: "local" };
  const initial = info();
  assert.equal(initial.config.routing.l0_enabled, false);
  assert.equal(initial.config.routing.decision_enabled, false);
  assert.equal(initial.decision.key_configured, false);
  env.GEMINI_API_KEY = "test-only";
  save({ mode: "auto" });
  assert.equal(route("L0", profile).isError, true);
  assert.equal(route("L1", profile).data.tier, "L1");
  assert.equal(call("test_decision_connection", { confirm: true }).isError, true);
  save({ mode: "manual", l0_enabled: true, decision_enabled: true });
  assert.equal(route(undefined, profile).data.decision, undefined);
  save({ mode: "auto" });
  assert.equal(route("L2").data.decision.status, "no_profile");
  for (const bad of [{ ...profile, source: "private" }, { ...profile, risk: "private" }, { kind: "copy" }]) {
    assert.equal(route("L1", bad).isError, true);
  }
  const fast = route("L1", profile).data;
  assert.equal(fast.tier, "L0");
  assert.equal(fast.decision.status, "skipped_l0");
  assert.equal(fast.worker_tool, "run_codebuddy_worker");
  assert.equal(fast.verification, "host_diff_and_local_check");
  assert.deepEqual(fast.tribunal.members, []);
  assert.deepEqual(fast.advisory.members, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(call("test_decision_connection", { confirm: true }).data.status, "compared");
  assert.equal(info().decision.samples, 0);
  const ordinary = { ...profile, kind: "bugfix", domain: "ui" };
  const result = route("L1", ordinary).data;
  assert.equal(result.tier, "L1");
  assert.equal(result.decision.tier, "L3");
  assert.equal(result.decision.needs_review, true);
  assert.equal(result.decision.input_tokens, 42);
  assert.equal(result.tribunal.members.length, 1);
  const requests = fs.readFileSync(file, "utf8").trim().split("\n").map(row => JSON.parse(row));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "https://generativelanguage.googleapis.com/v1beta/decisions");
  assert.equal(requests[1].auth, true);
  assert.equal(requests[1].redirect, "error");
  assert.equal(requests[1].request.model, "gemini-decision-2");
  assert.deepEqual(JSON.parse(requests[1].request.input), ordinary);
  const historyPath = path.join(root, "decision-history.json");
  const saved = JSON.parse(fs.readFileSync(historyPath, "utf8"));
  saved[0].extra = "private-test-response";
  saved.push({ ...saved[0], risk: "private-test-response" });
  fs.writeFileSync(historyPath, JSON.stringify(saved));
  assert.doesNotMatch(JSON.stringify(info()), /private-test-response/);
  assert.equal(info().decision.samples, 1);
  assert.equal(info().decision.matches, 0);
  env.TEST_HTTP_ERROR = "1";
  const throttled = route("L2", ordinary).data;
  assert.equal(throttled.decision.status, "rate_limited");
  assert.equal(throttled.tier, "L2");
  assert.equal(info().decision.latest.local_tier, "L1");
  assert.equal(info().decision.latest.effective_tier, "L2");
  env.GEMINI_API_KEY = "";
  const missing = route("L2", ordinary).data;
  assert.equal(missing.decision.status, "key_missing");
  assert.equal(missing.worker, result.worker);
  const history = fs.readFileSync(path.join(root, "decision-history.json"), "utf8");
  assert.doesNotMatch(history + JSON.stringify(info()), /private-test-response|test-only|single_file/);
});

test("real MCP dispatch binds single-use feedback to the executed model, effort and tier", t => {
  const { call, root } = fixture(t);
  const save = selection => call("save_council_config", { config: { worker: { codex: { enabled: true } },
    routing: { mode: "auto", selection } } });
  assert.equal(call("sync_model_catalog", {}).isError, true);
  assert.equal(call("sync_model_catalog", { confirm: true }).isError, true);
  assert.equal(call("get_council_config", {}).data.config.routing.selection.mode, "off");
  const m = { worker: "codex", model: "demo", effort: "medium", score: 54, usd: 1 };
  assert.equal(save({ mode: "auto", models: [m] }).isError, false);
  assert.equal(save({ models: [m, m] }).isError, true);
  const route = () => call("resolve_council_route", { tier: "L2" }).data;
  const plan = route();
  assert.equal(plan.worker_tool, "run_codex_worker");
  const args = { ...plan.worker_args, workdir: root, task: "fixture:private-work" };
  const result = call(plan.worker_tool, args);
  assert.equal(result.isError, false, result.text);
  const receipt = result.data.rating_receipt;
  assert.ok(receipt);
  assert.equal(call(plan.worker_tool, { ...args, session_id: "resume" }).data.rating_receipt, undefined);
  assert.equal(call(plan.worker_tool, { ...args, task: "fixture:empty" }).data.rating_receipt, undefined);
  const report = id => call("record_model_outcome", { receipt: id, result: "passed" });
  assert.equal(report("invented").isError, true);
  assert.deepEqual(call("get_model_data", {}).data.stats, {});
  assert.equal(report(receipt).isError, false);
  assert.equal(report(receipt).isError, true);
  const stats = call("get_model_data", {}).data.stats["codex|demo|medium"].L2;
  assert.equal(stats.passed, 1);
  assert.equal(stats.count, 1);
  assert.ok(route().selection.recommendation.score > m.score);
  const history = path.join(root, "model-outcomes.json");
  assert.doesNotMatch(fs.readFileSync(history, "utf8"), /private-work|fixture|workdir/);
  fs.writeFileSync(history, "{");
  assert.equal(route().selection.recommendation.score, m.score);
  assert.equal(call(plan.worker_tool, args).isError, false);
  assert.equal(fs.readFileSync(history, "utf8"), "{");
  assert.equal(save({ models: [] }).isError, false);
});

test("local credential checks use hints without launching a model or exposing secrets", t => {
  const { call, root, env } = fixture(t);
  const marker = "fixture-sensitive-data";
  env.CODEBUDDY_API_KEY = marker;
  fs.writeFileSync(path.join(root, ".env"), "# DEEPSEEK_API_KEY=ignored\nOTHER=none\n");
  const health = call("check_workers_health", {});
  assert.equal(health.data.codebuddy.auth, "credential");
  assert.equal(health.data.codex.auth, "signed_in");
  assert.equal(health.data.dsh.status, "auth_missing");
  assert.ok(!health.text.includes(marker));
  fs.writeFileSync(path.join(root, ".env"), "DEEPSEEK_API_KEY=" + marker);
  const updated = call("check_workers_health", {});
  assert.equal(updated.data.dsh.auth, "credential");
  assert.ok(!updated.text.includes(marker));
  assert.ok(!fs.existsSync(path.join(root, "connection.json")));
});

test("connection checks use isolated read-only commands, match saved settings and return no raw diagnostics", t => {
  const { root, call, env } = fixture(t);
  const log = path.join(root, "connection.json");
  const check = (args, answer = "COUNCIL_OK") => call("test_worker_connection", args, answer);
  const opts = { provider: "codex", confirm: true, expected_model: "" };
  for (const invalid of [{ confirm: false }, { provider: "other" }, { workdir: root }, { prompt: "extra" },
    { expected_model: "stale" }, { confirm: undefined }]) {
    assert.equal(check({ ...opts, ...invalid }).isError, true);
  }
  assert.equal(check({ ...opts, provider: "dsh", expected_stored_auth: false }).data.status, "auth_missing");
  assert.ok(!fs.existsSync(log));
  call("save_council_config", { config: { worker: {
    codex: { sandbox: "danger-full-access" }, codebuddy: { permission_mode: "bypass", model: "sample" },
    dsh: { permission_mode: "full-access", use_stored_auth: true },
  } } });
  for (const args of [opts, { ...opts, provider: "codebuddy", expected_model: "sample" },
    { ...opts, provider: "dsh", expected_stored_auth: true }]) {
    const response = check(args);
    assert.equal(response.isError, false, response.text);
    assert.equal(response.data.status, "connected");
    const job = JSON.parse(fs.readFileSync(log, "utf8"));
    assert.equal(path.dirname(job.cwd), root);
    assert.equal(fs.existsSync(job.cwd), false);
    assert.ok(job.prompt.includes("COUNCIL_OK"));
    assert.ok(job.args.includes(args.provider === "codebuddy" ? "plan" : "read-only"));
    assert.ok(!job.args.includes("-y"));
    if (args.provider === "codex") assert.ok(job.args.includes("--ephemeral"));
    if (args.provider === "codebuddy") assert.ok(job.args.includes("sample") && job.args.includes("--tools"));
    if (args.provider === "dsh") assert.ok(job.overlay.includes("id: credentials"));
    assert.doesNotMatch(response.text, /COUNCIL_OK|session_id|stderr|fixture/);
  }
  const unexpected = check(opts, "no match");
  assert.equal(unexpected.data.status, "unexpected_reply");
  assert.ok(!unexpected.text.includes("no match"));
  for (const [failure, status] of [["invalid_api_key", "auth_failed"], ["model_not_found", "model_unavailable"],
    ["429", "rate_limited"], ["ECONNRESET", "network_error"], ["not logged in", "auth_missing"]]) {
    env.TEST_CLI_FAILURE = failure + " fixture-sensitive-data";
    const response = check(opts);
    assert.equal(response.isError, true);
    assert.equal(response.data.status, status);
    assert.doesNotMatch(response.text, /fixture-sensitive-data/);
  }
  assert.ok(!fs.readdirSync(root).some(file => file.startsWith("council-connect-")));
});

test("health detects a broken headless entry despite a working version command", t => {
  const { call, env } = fixture(t);
  env.TEST_BROKEN = "dsh";
  env.TEST_LOGGED_OUT = "1";
  const result = call("check_workers_health", {});
  assert.equal(result.data.dsh.ok, false);
  assert.equal(result.data.dsh.status, "startup_failed");
  assert.equal(result.data.dsh.version, "fixture 1.0");
  assert.equal(result.data.codex.status, "auth_missing");
  assert.equal(result.data.codex.ok, false);
  assert.equal(result.data.codebuddy.ok, true);
  assert.doesNotMatch(result.text, /probe diagnostic/);
});

test("routing selects light across providers and falls back without leaking pinned model settings", t => {
  const { call, env, root } = fixture(t);
  const members = [{ id: "off", enabled: false }, { id: "first", provider: "codex" }, { id: "last" }];
  call("save_council_config", { config: {
    routing: { mode: "auto", tiers: {
      L1: { worker: "dsh", worker_model: "only-dsh" },
      L3: { worker: "codex", worker_model: "only-codex" },
    } },
    worker: { codex: { enabled: true }, codebuddy: { model: "local-default" } },
    advisory: { members }, tribunal: { members },
  } });
  env.TEST_BROKEN = "dsh";
  const plan = call("resolve_council_route", { tier: "L1" });
  assert.equal(plan.isError, false, plan.text);
  assert.equal(plan.data.worker, "codebuddy");
  assert.equal(plan.data.worker_tool, "run_codebuddy_worker");
  assert.equal(plan.data.requested_worker, "dsh");
  assert.ok(plan.data.fallback_reason);
  assert.deepEqual(plan.data.worker_args, { model: "local-default" });
  const dispatched = call(plan.data.worker_tool, { workdir: root, task: "implement", ...plan.data.worker_args });
  assert.equal(dispatched.isError, false);
  assert.equal(dispatched.data.worker, "codebuddy");
  assert.equal(dispatched.data.model, "local-default");
  for (const stage of ["advisory", "tribunal"]) {
    assert.deepEqual(plan.data[stage].members.map(m => m.id), ["first"]);
    assert.equal(plan.data[stage].members[0].reasoning_effort, "low");
  }
  const slice = call("resolve_council_route", { tier: "L1", work_order_tier: "L3" });
  assert.deepEqual(slice.data.worker_args, { model: "only-codex", reasoning_effort: "high" });
  assert.equal(slice.data.tribunal.max_rework_rounds, 1);
  assert.equal(slice.data.advisory.members.length, 1);
});

test("no silent loss of selected judges and no dispatch with an empty tribunal", t => {
  const { call, env } = fixture(t);
  env.TEST_BROKEN = "dsh";
  for (const judge of [{ id: "off", enabled: false }, { id: "broken", provider: "dsh" }]) {
    call("save_council_config", { config: { tribunal: { members: [judge] } } });
    const result = call("resolve_council_route", {});
    assert.equal(result.isError, true);
    assert.match(result.text, /judges|unavailable CLI/);
  }
});

test("timeout stops the worker and its child and returns an error", t => {
  const { root, call } = fixture(t);
  const result = call("run_codebuddy_worker", { workdir: root, task: "fixture:slow", timeout_seconds: 5 });
  assert.equal(result.isError, true);
  assert.equal(result.data.timedOut, true);
  const pids = JSON.parse(fs.readFileSync(path.join(root, "started.json"), "utf8"));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("routing respects manual selection, disabled workers and exhausted fallback", t => {
  const { call, env } = fixture(t);
  const resolve = args => call("resolve_council_route", args);
  const save = config => call("save_council_config", { config });
  assert.equal(resolve({}).data?.worker, "codebuddy");
  save({ worker: { default_worker: "dsh" } });
  env.TEST_BROKEN = "dsh";
  assert.equal(resolve({}).isError, true);
  save({ routing: { mode: "auto", allow_per_work_order_override: false,
    tiers: { L1: { worker: "codex", advisory_mode: "skip" } } } });
  assert.equal(resolve({}).isError, true);
  assert.equal(resolve({ tier: "L1", work_order_tier: "L3" }).isError, true);
  const plan = resolve({ tier: "L1" });
  assert.equal(plan.data.worker, "codebuddy");
  assert.deepEqual(plan.data.advisory.members, []);
  env.TEST_BROKEN = "codebuddy,dsh";
  assert.equal(resolve({ tier: "L1" }).isError, true);
});

test("cancellation stops the requested worker tree, leaving concurrent calls intact", async t => {
  const { root, env } = fixture(t);
  const bridge = spawn(process.execPath, ["--import", stub, server, "--data-dir=" + root], {
    env, windowsHide: true, timeout: 15000,
  });
  const closed = once(bridge, "close");
  let output = "";
  bridge.stdout.on("data", data => output += data);
  const send = msg => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const worker = (id, task) => send({ id, method: "tools/call", params: {
    name: "run_codebuddy_worker", arguments: { workdir: root, task },
  } });
  const started = path.join(root, "started.json");
  try {
    worker(0, "fixture:slow");
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await delay(50);
    assert.ok(fs.existsSync(started), "worker did not start");
    const pids = JSON.parse(fs.readFileSync(started, "utf8"));
    worker("other", "normal");
    send({ method: "notifications/cancelled", params: { requestId: 0 } });
    send({ method: "ping", id: 2 });
    await delay(1500);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    bridge.stdin.end();
    await closed;
  }
  const responses = output.trim().split("\n").map(s => JSON.parse(s));
  assert.equal(responses.find(r => r.id === "other").result.isError, false);
  assert.ok(responses.some(r => r.id === 2));
  assert.ok(!responses.some(r => r.id === 0));
});

test("partial saves keep other settings across restarts and replace only supplied member lists", t => {
  const { call } = fixture(t);
  const save = config => {
    const res = call("save_council_config", { config });
    assert.equal(res.isError, false, res.text);
    return res.data.config;
  };
  const initial = call("get_council_config", {}).data.config;
  const first = save({
    worker: { default_worker: "dsh", codex: { enabled: true, model: "custom", timeout_seconds: 120 } },
    routing: { mode: "auto", tiers: { L1: { worker: "codex", worker_model: "example" } } },
    advisory: { members: [initial.advisory.members[2], initial.advisory.members[0]] },
  });
  const next = save({ tribunal: { max_rework_rounds: 0 } });
  assert.deepEqual(next, { ...first, tribunal: { ...first.tribunal, max_rework_rounds: 0 } });
  const final = save({
    routing: { tiers: { L1: { worker_model: "" } } },
    worker: { codex: { enabled: false } },
    advisory: { members: [first.advisory.members[1]] },
  });
  assert.equal(final.routing.tiers.L1.worker_model, "");
  assert.equal(final.routing.tiers.L1.worker, "codex");
  assert.deepEqual(final.worker.codex, { ...first.worker.codex, enabled: false });
  assert.deepEqual(final.advisory.members, [first.advisory.members[1]]);
  assert.deepEqual(call("get_council_config", {}).data.config, final);
  assert.deepEqual(call("reset_council_config", {}).data.config, initial);
});

test("failed replacement keeps the old configuration and leaves no temporary file", t => {
  const { root, call, env } = fixture(t);
  const save = mode => call("save_council_config", { config: { routing: { mode } } });
  assert.equal(save("auto").isError, false);
  env.TEST_RENAME_FAILURE = "1";
  assert.equal(save("manual").isError, true);
  assert.equal(call("get_council_config", {}).data.config.routing.mode, "auto");
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith(".tmp")), []);
  delete env.TEST_RENAME_FAILURE;
  assert.equal(save("manual").data.config.routing.mode, "manual");
});

test("invalid patches and an unreadable source cannot overwrite saved settings", t => {
  const { root, call } = fixture(t);
  const file = path.join(root, "council-config.json");
  call("save_council_config", { config: { routing: { mode: "auto" } } });
  const before = fs.readFileSync(file, "utf8");
  for (const config of [undefined, null, [], { routing: null }, { worker: { codex: [] } },
    { advisory: { members: {} } }, { tribunal: { members: [] } }]) {
    assert.equal(call("save_council_config", { config }).isError, true, JSON.stringify(config) ?? "missing config");
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  fs.writeFileSync(file, "{incomplete");
  assert.equal(call("save_council_config", { config: { worker: { default_worker: "dsh" } } }).isError, true);
  assert.equal(fs.readFileSync(file, "utf8"), "{incomplete");
  assert.equal(call("reset_council_config", {}).isError, false);
});

test("legacy role settings still migrate during partial saves", t => {
  const { root, call } = fixture(t);
  const legacy = { version: 1, advisory: { roles: { architect: false }, model: "flash" } };
  fs.writeFileSync(path.join(root, "council-config.json"), JSON.stringify(legacy));
  const res = call("save_council_config", { config: { worker: { default_worker: "dsh" } } });
  assert.equal(res.data.config.advisory.members[0].enabled, false);
  assert.equal(res.data.config.advisory.members[0].model, "flash");
  assert.equal(res.data.config.version, 2);
});

test("inspection includes committed, staged, unstaged and new files without staging anything", t => {
  const { git, create, call } = fixture(t);
  const { workdir, base_commit } = create();
  const write = (name, text) => fs.writeFileSync(path.join(workdir, name), text + "\n");
  write("tracked.txt", "committed");
  git(workdir, "commit", "-qam", "worker");
  const committed = call("inspect_worktree_diff", { workdir });
  assert.match(committed.data.diff, /\+committed/);
  assert.equal(committed.data.base_commit, base_commit);
  write("staged.txt", "staged change");
  git(workdir, "add", "staged.txt");
  write("tracked.txt", "unstaged change");
  write("用例 [1].txt", "新测试");
  const before = git(workdir, "status", "--porcelain");
  const { data, isError } = call("inspect_worktree_diff", { workdir });
  assert.equal(isError, false);
  assert.match(data.diff, /\+staged change/);
  assert.match(data.diff, /\+unstaged change/);
  assert.match(data.diff, /\+新测试/);
  assert.deepEqual(data.untrackedFiles, ["用例 [1].txt"]);
  assert.match(data.diffStat, /3 files changed/);
  assert.equal(data.diffTruncated, false);
  assert.equal(git(workdir, "status", "--porcelain"), before);
  const limited = call("inspect_worktree_diff", { workdir, max_diff_chars: 20 });
  assert.equal(limited.data.diffTruncated, true);
});

test("inspection supports an explicit base, and reports unavailable evidence", t => {
  const { git, create, call, repo, root } = fixture(t);
  const { base_commit } = create();
  fs.writeFileSync(path.join(repo, "tracked.txt"), "next\n");
  git(repo, "commit", "-qam", "next");
  assert.match(call("inspect_worktree_diff", { workdir: repo, base_commit }).data.diff, /\+next/);
  assert.equal(call("inspect_worktree_diff", { workdir: repo, base_commit: "missing" }).isError, true);
  assert.equal(call("inspect_worktree_diff", { workdir: root }).isError, true);
});

test("legacy worktrees require an explicit base and large patches survive the MCP pipe", t => {
  const { git, create, call } = fixture(t);
  const { workdir, base_commit } = create();
  const privateDir = git(workdir, "rev-parse", "--absolute-git-dir");
  fs.unlinkSync(path.join(privateDir, "council-base"));
  const absent = call("inspect_worktree_diff", { workdir });
  assert.equal(absent.isError, true);
  assert.match(absent.text, /base_commit/);
  git(workdir, "rm", "-q", "tracked.txt");
  fs.writeFileSync(path.join(workdir, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(workdir, "ignored.txt"), "skipped\n");
  const content = "一行中文\n".repeat(24000);
  fs.writeFileSync(path.join(workdir, "large.txt"), content);
  const result = call("inspect_worktree_diff", { workdir, base_commit, max_diff_chars: 250000 });
  assert.equal(result.isError, false);
  assert.equal(result.data.diffTruncated, false);
  assert.match(result.data.diff, /-start/);
  assert.ok(!result.data.diff.includes("skipped"));
  assert.equal(result.data.diff.split("+一行中文").length - 1, 24000);
});

test("cleanup preserves an unmerged worktree and rejects a mismatched branch", t => {
  const { git, repo, create, call } = fixture(t);
  const { workdir, cleanup } = create();
  git(workdir, "commit", "--allow-empty", "-qm", "not merged");
  const tip = git(workdir, "rev-parse", "HEAD");
  const refused = call("cleanup_worktree", cleanup);
  assert.equal(refused.isError, true);
  assert.equal(git(workdir, "rev-parse", "HEAD"), tip);
  git(repo, "merge", "--ff-only", "-q", cleanup.branch_name);
  git(repo, "branch", "other");
  assert.equal(call("cleanup_worktree", { ...cleanup, branch_name: "other", force: true }).isError, true);
  assert.equal(git(repo, "rev-parse", "other"), tip);
  const done = call("cleanup_worktree", cleanup);
  assert.equal(done.isError, false, done.text);
  assert.equal(done.data.branchDeleted, true);
  assert.equal(fs.existsSync(workdir), false);
});

test("cleanup keeps uncommitted files by default and honors an explicit discard", t => {
  const { git, create, call, repo } = fixture(t);
  const { workdir, cleanup } = create();
  const file = path.join(workdir, "new.txt");
  fs.writeFileSync(file, "pending");
  assert.equal(call("cleanup_worktree", { ...cleanup, force: false }).isError, true);
  assert.equal(fs.readFileSync(file, "utf8"), "pending");
  git(workdir, "commit", "--allow-empty", "-qm", "discard this fixture");
  const discarded = call("cleanup_worktree", { ...cleanup, force: true });
  assert.equal(discarded.isError, false, discarded.text);
  assert.equal(discarded.data.branchDeleted, true);
  assert.equal(git(repo, "branch", "--list", cleanup.branch_name), "");
});

const pass = { verdict: "PASS", summary: "ok", issues: [] };
const issue = { worker: "codex", severity: "blocker", location: "a:1", description: "bug", fix_suggestion: "fix" };
const reject = { verdict: "REJECT", summary: "fix", issues: [issue] };
const fence = obj => "```json\n" + JSON.stringify(obj) + "\n```";

test("tribunal uses the final verdict and accepts valid plain JSON", t => {
  const { root, call } = fixture(t);
  const args = { stage: "tribunal", provider: "codex", workdir: root, prompt: "review" };
  const result = call("run_council_panelist", args, fence(pass) + "\nFinal:\n" + fence(reject));
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(result.data.parsed_verdict, reject);
  assert.deepEqual(call("run_council_panelist", args, JSON.stringify(pass)).data.parsed_verdict, pass);
  assert.equal(call("run_council_panelist", { ...args, stage: "advisory" }, "advice").isError, false);
});

test("missing, malformed or conflicting verdicts cannot pass", t => {
  const { root, call } = fixture(t);
  const args = { stage: "tribunal", provider: "codex", workdir: root, prompt: "review" };
  for (const answer of [
    "no verdict", fence({ verdict: "PASS" }), fence({ ...pass, issues: [issue] }),
    fence({ ...pass, issues: [{ ...issue, severity: "major" }] }),
    fence({ ...reject, issues: [{ severity: "minor" }] }), fence(pass) + "\n```json\n{",
    fence({ ...reject, issues: [] }), fence({ ...pass, summary: " " }),
    fence({ ...reject, issues: [{ ...issue, location: "" }] }),
  ]) {
    const result = call("run_council_panelist", args, answer);
    assert.equal(result.isError, true, answer);
    assert.equal(result.data.parsed_verdict, null);
    assert.ok(result.data.errors.length);
  }
});

test("Codex puts exec options before resume and sends rework on stdin", t => {
  const { root, call } = fixture(t);
  call("save_council_config", { config: { worker: { codex: { enabled: true } } } });
  for (const mode of [{ session_id: "fixture" }, { continue_latest: true }, {}]) {
    const result = call("run_codex_worker", {
      workdir: root, task: "fix again", add_dirs: [root], model: "example", reasoning_effort: "high", ...mode,
    });
    assert.equal(result.isError, false, result.text);
    const { args, prompt } = JSON.parse(result.data.final_answer);
    assert.equal(prompt, "fix again");
    assert.equal(args[0], "exec");
    const resume = args.indexOf("resume");
    const execArgs = resume < 0 ? args : args.slice(0, resume);
    for (const flag of ["--sandbox", "--add-dir"]) assert.ok(execArgs.includes(flag), args.join(" "));
    assert.equal(args[args.indexOf("--model") + 1], "example");
    assert.ok(args.includes('model_reasoning_effort="high"'));
    assert.equal(args.at(-1), "-");
    if (mode.session_id || mode.continue_latest) {
      assert.ok(resume > 0);
      assert.equal(args[resume + 1], mode.session_id || "--last");
    } else assert.equal(resume, -1);
  }
});

test("DSH applies per-request model and login overlays and removes them after use", t => {
  const { call, root, env } = fixture(t);
  const args = { workdir: root, model: "deepseek-v4-pro" };
  const worker = call("run_dsh_worker", { ...args, task: "test", use_stored_auth: true, session_id: "s" });
  const reviewer = call("run_council_panelist", { ...args, provider: "dsh", stage: "advisory", prompt: "test" });
  for (const result of [worker, reviewer]) {
    assert.equal(result.isError, false, result.text);
    const { args: flags, overlay } = JSON.parse(result.data.final_answer);
    assert.ok(!flags.includes("--model") && flags.includes("--patch"));
    assert.equal(fs.existsSync(flags[flags.indexOf("--patch") + 1]), false);
    assert.match(overlay, /"provider":"demo","model":"deepseek-v4-pro"/);
    assert.equal(overlay.includes("id: credentials"), result === worker);
    assert.equal(flags.includes("read-only"), result === reviewer);
    assert.equal(flags.includes("--session-id"), result === worker);
  }
  env.TEST_DSH_DUMP = "unrelated configuration";
  const failed = call("run_dsh_worker", { ...args, task: "test" });
  assert.ok(failed.isError);
  assert.doesNotMatch(failed.text, /unrelated configuration/);
  const plain = call("run_dsh_worker", { workdir: root, task: "test" });
  assert.equal(plain.isError, false);
  assert.ok(!JSON.parse(plain.data.final_answer).args.includes("--patch"));
});
