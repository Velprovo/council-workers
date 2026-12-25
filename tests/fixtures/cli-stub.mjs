// Preloaded only in the test server process. Git runs normally, no model CLI is started.
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

if (process.env.TEST_RENAME_FAILURE === "1") {
  fs.renameSync = () => { throw Object.assign(new Error("fixture rename failure"), { code: "EEXIST" }); };
}

// No network in integration tests, even on developer machines with real credentials.
globalThis.fetch = async (url, options) => {
  const request = JSON.parse(options.body);
  fs.appendFileSync(path.join(process.env.TMP, "decision-calls.jsonl"), JSON.stringify({
    url, request, redirect: options.redirect, auth: options.headers["x-goog-api-key"] === "test-only",
  }) + "\n");
  if (process.env.TEST_HTTP_ERROR) return new Response("private-test-response", { status: 429 });
  const choice = (value, confidence) => ({ type: "choice", choice: value, confidence });
  return Response.json({
    answers: { tier: choice("L3", 0.95), risk: choice("high", 0.82), execution: choice("review", 0.92) },
    usage: { total_input_tokens: 42 }, additional: "private-test-response",
  });
};

const spawn = childProcess.spawn;
childProcess.spawn = (bin, args, options) => {
  if (bin === "git" || bin === "taskkill") return spawn(bin, args, options);
  if (!["codex", "codebuddy", "dsh"].includes(bin)) throw new Error("Unexpected CLI in test: " + bin);
  if (bin === "dsh" && args.join(" ") === "--profile headless --dump-config") {
    const dump = process.env.TEST_DSH_DUMP ?? "- id: agent-default-model\n  config:\n    provider: demo\n    model: old";
    return spawn(process.execPath, ["-e", "console.log(" + JSON.stringify(dump) + ")"], options);
  }
  const check = args.includes("--version") || args.includes("--help") || args[0] === "login";
  if (check) {
    const answers = {
      "--version": "fixture 1.0",
      "--help": "--print --output-format",
      "exec --help": "--json --sandbox",
      "--profile headless --help": "--json --permission-mode",
      "login status": "logged in",
    };
    const result = answers[args.join(" ")];
    const fail = (args.includes("--help") && process.env.TEST_BROKEN?.split(",").includes(bin))
      || (args[0] === "login" && process.env.TEST_LOGGED_OUT);
    return spawn(process.execPath, ["-e", fail || !result
      ? "console.error('probe diagnostic'); process.exitCode = 1"
      : "console.log(" + JSON.stringify(result) + ")"], options);
  }
  const script = `
    process.stdin.setEncoding("utf8");
    let prompt = "";
    process.stdin.on("data", s => prompt += s);
    process.stdin.on("end", () => {
      if (prompt === "fixture:slow") {
        const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {
          stdio: "ignore", windowsHide: true,
        });
        require("node:fs").writeFileSync("started.json", JSON.stringify([process.pid, child.pid]));
        return;
      }
      const args = process.argv.slice(1);
      const overlay = args.includes("--patch") ? require("node:fs").readFileSync(args[args.indexOf("--patch") + 1], "utf8") : undefined;
      if (prompt.startsWith("Connectivity check.")) {
        require("node:fs").writeFileSync(require("node:path").join(process.env.TMP, "connection.json"),
          JSON.stringify({ cwd: process.cwd(), prompt, args, overlay }));
        if (process.env.TEST_CLI_FAILURE) {
          console.error(process.env.TEST_CLI_FAILURE);
          process.exitCode = 1;
          return;
        }
      }
      const text = process.env.TEST_ANSWER ?? JSON.stringify({ args, prompt, overlay });
      if (prompt.endsWith("fixture:login")) {
        console.error("Authentication required. Please use /login command to sign in to your account");
        return;
      }
      if (prompt.endsWith("fixture:empty")) return;
      if (prompt.endsWith("fixture:oversized")) {
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "partial" } }));
        return process.stdout.write("字".repeat(3 * 1024 * 1024));
      }
      if (process.env.TEST_BIN === "codebuddy") return console.log(JSON.stringify({ result: text }));
      if (process.env.TEST_BIN === "dsh") return console.log(JSON.stringify({ type: "final", text }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "fixture" }));
      if (prompt === "fixture:patch-denied") {
        console.log(JSON.stringify({ type: "item.completed", item: { type: "file_change", status: "failed" } }));
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
    });
  `;
  return spawn(process.execPath, ["-e", script, "--", ...args], {
    ...options, env: { ...options.env, TEST_BIN: bin },
  });
};
syncBuiltinESMExports();
