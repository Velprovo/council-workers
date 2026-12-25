export const label = "Codex";
export const probe = { args: ["exec", "--help"], flags: ["--json", "--sandbox"] };

function appendPromptArgs(args, model, reasoning) {
  if (model) args.push("--model", model);
  if (reasoning) args.push("-c", `model_reasoning_effort="${reasoning}"`);
  args.push("-");
}

export function workerCommand({ options, config, model, directoryArgs = [] }) {
  const sandbox = options.sandbox || config.sandbox || "workspace-write";
  const reasoning = options.reasoning_effort !== undefined ? options.reasoning_effort : config.reasoning_effort;
  // --sandbox and --add-dir belong to exec, not the resume subcommand.
  const args = ["exec", "--sandbox", sandbox, ...directoryArgs];
  if (options.session_id) args.push("resume", options.session_id);
  else if (options.continue_latest) args.push("resume", "--last");
  args.push("--json", "--skip-git-repo-check");
  appendPromptArgs(args, model, reasoning);
  return { args, sandbox };
}

export function panelistCommand({ model, reasoning }) {
  const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"];
  appendPromptArgs(args, model, reasoning);
  return { args, reasoning };
}

export function parseOutput(stdout) {
  let threadId = null;
  let usage = null;
  const agentMessages = [];
  const toolCalls = [];
  const errors = [];
  const failedFiles = new Set();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.thread_id && !threadId) threadId = evt.thread_id;
      if (evt.type === "thread.started" && evt.thread_id) {
        threadId = evt.thread_id;
      } else if (evt.type === "item.completed" && evt.item) {
        const item = evt.item;
        if (item.type === "agent_message" && typeof item.text === "string") {
          agentMessages.push(item.text);
        } else if (item.type === "command_execution" || item.type === "file_change" || item.type === "mcp_tool_call") {
          // A denied patch can still end with turn.completed and process exit 0.
          // A later successful patch can recover the same paths within this turn.
          if (item.type === "file_change") {
            const changes = Array.isArray(item.changes) && item.changes.length ? item.changes : [{}];
            for (const change of changes) {
              const file = change?.path || "(unknown path)";
              if (item.status === "failed" || item.status === "declined") failedFiles.add(file);
              if (item.status === "completed") failedFiles.delete(file);
            }
          }
          toolCalls.push({
            type: item.type,
            command: item.command,
            status: item.status,
            exit_code: item.exit_code,
          });
        }
      } else if (evt.type === "turn.completed" && evt.usage) {
        usage = evt.usage;
      } else if (evt.type === "turn.failed" || evt.type === "error") {
        errors.push(evt.error?.message || evt.message || JSON.stringify(evt));
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  if (failedFiles.size) errors.push(`Codex file change failed: ${[...failedFiles].join(", ")}`);
  const finalText = agentMessages.at(-1) ?? null;

  return {
    sessionId: threadId,
    finalText,
    toolCallsCount: toolCalls.length,
    toolCallsPreview: toolCalls.slice(0, 30),
    usage,
    errors,
  };
}
