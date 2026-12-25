import assert from "node:assert/strict";
import test from "node:test";
import { adapters } from "../scripts/adapters/index.mjs";
import { WORKER_IDS } from "../scripts/routing.mjs";
import { TOOLS } from "../scripts/tool-definitions.mjs";

test("each routable CLI has a worker tool, a startup probe and a read-only panelist", () => {
  assert.deepEqual(Object.keys(adapters).sort(), [...WORKER_IDS].sort());
  const panel = TOOLS.find(tool => tool.name === "run_council_panelist");
  for (const id of WORKER_IDS) {
    assert.ok(TOOLS.some(tool => tool.name === `run_${id}_worker`));
    assert.ok(panel.inputSchema.properties.provider.enum.includes(id));
    assert.ok(adapters[id].probe.args.includes("--help"));
    assert.ok(adapters[id].probe.flags.length);
  }
});

test("panelists receive a read-only command even with writable worker defaults", () => {
  const input = {
    config: { permission_mode: "bypass", sandbox: "workspace-write" },
    model: "example", reasoning: "high",
  };
  assert.deepEqual(adapters.codebuddy.panelistCommand(input).args, [
    "-p", "--output-format", "json", "--permission-mode", "plan", "--model", "example",
  ]);
  assert.deepEqual(adapters.codex.panelistCommand(input).args, [
    "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only",
    "--model", "example", "-c", 'model_reasoning_effort="high"', "-",
  ]);
  assert.deepEqual(adapters.dsh.panelistCommand(input).args, [
    "--profile", "headless", "--json", "--permission-mode", "read-only",
    "--approval-policy", "never",
  ]);
});

test("worker commands keep per-CLI resume flags, directory order and explicit empty reasoning", () => {
  const input = {
    options: { session_id: "session", continue_latest: true, reasoning_effort: "" },
    config: { permission_mode: "acceptEdits", sandbox: "workspace-write", reasoning_effort: "high" },
    directoryArgs: ["--add-dir", "with spaces"],
    model: "test",
  };
  assert.deepEqual(adapters.codebuddy.workerCommand(input).args, [
    "-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--model", "test",
    "--resume", "session", "--add-dir", "with spaces",
  ]);
  assert.deepEqual(adapters.codex.workerCommand(input).args, [
    "exec", "--sandbox", "workspace-write", "--add-dir", "with spaces", "resume", "session",
    "--json", "--skip-git-repo-check", "--model", "test", "-",
  ]);
  assert.deepEqual(adapters.dsh.workerCommand({ ...input, config: {} }).args, [
    "--profile", "headless", "--json", "--permission-mode", "workspace-write",
    "--approval-policy", "never", "--session-id", "session", "--add-dir", "with spaces",
  ]);
});

test("CodeBuddy accepts plain text, a single object or the last result after diagnostics", () => {
  const parse = adapters.codebuddy.parseOutput;
  assert.equal(parse("plain text\n").finalText, "plain text");
  assert.equal(parse('{"text":"one"}').finalText, "one");
  const result = parse('diagnostic\n{"result":"first"}\n{"session_id":"s","result":"last"}\n');
  assert.equal(result.sessionId, "s");
  assert.equal(result.finalText, "last");
  assert.ok(parse('{"is_error":true,"result":"failed"}').errors.length);
  assert.ok(parse('diagnostic\n{"is_error":true}').errors.length);
});

test("Codex only clears a failed patch after the same file was successfully patched", () => {
  const patch = (path, status) => JSON.stringify({
    type: "item.completed", item: { type: "file_change", status, changes: [{ path }] },
  });
  const parse = adapters.codex.parseOutput;
  const events = [patch("calc.cjs", "failed"), patch("test.cjs", "completed")];
  const failed = parse(events.join("\n"));
  assert.match(failed.errors.join(), /calc\.cjs/);
  assert.equal(failed.finalText, null);
  events.push(patch("calc.cjs", "completed"));
  assert.deepEqual(parse(events.join("\n")).errors, []);
});

test("Codex retains the latest message, usage, tool status and failed-turn errors", () => {
  const result = adapters.codex.parseOutput([
    { type: "thread.started", thread_id: "t1" },
    { type: "item.completed", item: { type: "agent_message", text: "first" } },
    { type: "item.completed", item: { type: "command_execution", exit_code: 1, status: "failed" } },
    { type: "item.completed", item: { type: "agent_message", text: "last" } },
    { type: "turn.completed", usage: { input_tokens: 11 } },
    { type: "turn.failed", error: { message: "failed" } },
  ].map(event => JSON.stringify(event)).join("\r\n"));
  assert.equal(result.sessionId, "t1");
  assert.equal(result.finalText, "last");
  assert.equal(result.usage.input_tokens, 11);
  assert.equal(result.toolCallsPreview[0].exit_code, 1);
  assert.deepEqual(result.errors, ["failed"]);
});

test("DSH gives the final event priority and records tool calls and errors", () => {
  const parse = adapters.dsh.parseOutput;
  const chunks = '{"type":"text","text":"one"}\n{"type":"text","text":"two"}';
  assert.equal(parse(chunks).finalText, "one\ntwo");
  const result = parse(chunks + '\n{"type":"tool_call","tool":"read"}\n' +
    '{"type":"final","text":"done","sessionId":"d1","reason":"stop"}\n{"type":"error","message":"failed"}');
  assert.equal(result.finalText, "done");
  assert.equal(result.sessionId, "d1");
  assert.equal(result.turnReason, "stop");
  assert.equal(result.toolCallsCount, 1);
  assert.deepEqual(result.errors, ["failed"]);
});

test("DSH overlays retain the selected route and reasoning without copying unrelated settings", () => {
  const dump = [
    "- id: agent-default-model", "  config:", "    provider: local", "    model: default",
    "    reasoningEffort: high", "- id: private", "  config:", "    secret: unrelated",
  ].join("\n");
  const model = 'quoted"\n- id: other';
  const patch = adapters.dsh.modelPatch(dump, model);
  assert.deepEqual(JSON.parse(patch.split("  config: ")[1]), { provider: "local", model, reasoningEffort: "high" });
  assert.equal(patch.trim().split("\n").length, 2);
  assert.doesNotMatch(patch, /unrelated/);
  assert.throws(() => adapters.dsh.modelPatch(dump.replace("provider: local", "provider: !!js dynamic"), model), /Cannot preserve/);
  assert.throws(() => adapters.dsh.modelPatch("", model), /Cannot preserve/);
  assert.match(adapters.dsh.parseOutput("", "dsh: MISSING_CREDENTIAL: ...").errors.join(), /authentication required/);
});
