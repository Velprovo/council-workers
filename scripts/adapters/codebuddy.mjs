export const label = "CodeBuddy";
export const probe = { args: ["--help"], flags: ["--print", "--output-format"] };

const printArgs = ["-p", "--output-format", "json"];

export function workerCommand({ options, config, model, directoryArgs = [] }) {
  const args = [...printArgs];
  const mode = options.permission_mode || config.permission_mode || "acceptEdits";
  if (mode === "bypass") args.push("-y");
  else args.push("--permission-mode", mode);
  if (model) args.push("--model", model);
  if (options.session_id) args.push("--resume", options.session_id);
  else if (options.continue_latest) args.push("-c");
  args.push(...directoryArgs);
  return { args };
}

export function panelistCommand({ model }) {
  const args = [...printArgs, "--permission-mode", "plan"];
  if (model) args.push("--model", model);
  return { args };
}

function parseResponse(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return { sessionId: null, finalText: "", rawParsed: null };

  try {
    const parsed = JSON.parse(trimmed);
    const text =
      parsed.result ??
      parsed.text ??
      parsed.message ??
      parsed.content ??
      (typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2));
    return {
      sessionId: parsed.session_id ?? parsed.sessionId ?? null,
      finalText: typeof text === "string" ? text : JSON.stringify(text, null, 2),
      rawParsed: parsed,
    };
  } catch {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        const text = parsed.result ?? parsed.text ?? parsed.message ?? null;
        if (text !== null || parsed.is_error === true) {
          return {
            sessionId: parsed.session_id ?? parsed.sessionId ?? null,
            finalText: typeof text === "string" ? text : JSON.stringify(text, null, 2),
            rawParsed: parsed,
          };
        }
      } catch {
        // continue
      }
    }
  }

  return { sessionId: null, finalText: trimmed, rawParsed: null };
}

export function parseOutput(stdout, stderr = "") {
  const result = parseResponse(stdout);
  if (!stdout.trim() && /authentication required/i.test(stderr)) {
    result.errors = ["CodeBuddy authentication required. Sign in with /login before retrying."];
  } else if (result.rawParsed?.is_error === true) {
    result.errors = ["CodeBuddy reported an error."];
  }
  return result;
}
