import { runSubprocess } from "../subprocess.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const label = "DSH";
export const probe = { args: ["--profile", "headless", "--help"], flags: ["--json", "--permission-mode"] };

// A DSH overlay replaces the entire config row. Accept only the scalar settings
// of agent-default-model and never copy or log the rest of the profile dump.
export function modelPatch(dump, model) {
  const lines = dump.split(/\r?\n/);
  const start = lines.findIndex(line => /^- id: agent-default-model\s*$/.test(line));
  const config = {};
  let inConfig = false;
  const unsupported = "Cannot preserve DSH headless model settings. Leave the model blank to use the CLI default.";
  if (start < 0) throw new Error(unsupported);
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("- ")) break;
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^  \S/.test(line)) {
      inConfig = /^  config:\s*$/.test(line);
      continue;
    }
    if (!inConfig) continue;
    const field = /^    (provider|model|reasoningEffort): (['"]?)([a-zA-Z0-9_./:-]+)\2\s*$/.exec(line);
    if (!field) throw new Error(unsupported);
    config[field[1]] = field[3];
  }
  if (!config.provider || !config.model) throw new Error(unsupported);
  return `- id: agent-default-model\n  config: ${JSON.stringify({ ...config, model })}\n`;
}

export async function prepareCommand(command, workdir) {
  let patch = "";
  if (command.model) {
    const dump = await runSubprocess({
      bin: "dsh", args: ["--profile", "headless", "--dump-config"], cwd: workdir, timeoutSec: 12,
    });
    if (dump.exitCode !== 0 || dump.timedOut || dump.stdoutTruncated) {
      throw new Error("Cannot read DSH headless settings. Check dsh --profile headless --dump-config locally.");
    }
    patch = modelPatch(dump.stdout, command.model);
  }
  if (command.useStoredAuth) {
    patch += ["credentials", "authorization", "deepseek-account"]
      .map(id => `- id: ${id}\n  disabled: false\n`).join("");
  }
  if (!patch) return command;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-dsh-"));
  const file = path.join(dir, "overlay.yml");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    fs.writeFileSync(file, patch, { encoding: "utf8", mode: 0o600 });
    return { args: ["--profile", "headless", "--patch", file, ...command.args.slice(2)], cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function headlessArgs(mode) {
  return ["--profile", "headless", "--json", "--permission-mode", mode, "--approval-policy", "never"];
}

export function workerCommand({ options, config, model, directoryArgs = [] }) {
  const mode = options.permission_mode || config.permission_mode || "workspace-write";
  const args = headlessArgs(mode);
  if (options.session_id) args.push("--session-id", options.session_id);
  args.push(...directoryArgs);
  const useStoredAuth = options.use_stored_auth !== undefined ? Boolean(options.use_stored_auth) : config.use_stored_auth;
  return { args, model, useStoredAuth };
}

export function panelistCommand({ model, config }) {
  return { args: headlessArgs("read-only"), model, useStoredAuth: config.use_stored_auth };
}

export function parseOutput(stdout, stderr = "") {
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

  if (!errors.length && /MISSING_CREDENTIAL:/.test(stderr)) {
    errors.push("DSH authentication required. Configure DEEPSEEK_API_KEY or enable stored credentials.");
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
