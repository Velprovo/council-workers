import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_TIMEOUT_SEC = 600;
export const MAX_TIMEOUT_SEC = 1800;
export const MAX_BUFFER_BYTES = 8 * 1024 * 1024; // 8 MB output cap per stream

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

export function resolveBinary(name) {
  if (process.platform !== "win32") return name;

  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, "pnpm", "bin", `${name}.cmd`));
    candidates.push(path.join(localAppData, "pnpm", "bin", `${name}.exe`));
    candidates.push(path.join(localAppData, "pnpm", `${name}.cmd`));
    candidates.push(path.join(localAppData, "pnpm", `${name}.exe`));
  }
  const appData = process.env.APPDATA;
  if (appData) {
    candidates.push(path.join(appData, "npm", `${name}.cmd`));
    candidates.push(path.join(appData, "npm", `${name}.exe`));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

// A request can own several simultaneous probes, plus later Git subprocesses.
const requestSignal = new AsyncLocalStorage();

export function withRequestSignal(signal, operation) {
  return requestSignal.run(signal, operation);
}

export function currentRequestSignal() {
  return requestSignal.getStore();
}

function terminateProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true, stdio: "ignore",
    });
    killer.once("error", () => child.kill());
    killer.once("exit", code => { if (code !== 0) child.kill(); });
  } else {
    // detached gives this subprocess its own process group.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

function captureStream(stream) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  stream.on("data", chunk => {
    const left = MAX_BUFFER_BYTES - bytes;
    if (chunk.length > left) truncated = true;
    if (left > 0) {
      const piece = chunk.subarray(0, left);
      chunks.push(piece);
      bytes += piece.length;
    }
  });
  return () => ({ text: Buffer.concat(chunks, bytes).toString("utf8"), truncated });
}

export function runSubprocess({ bin, args = [], cwd, env, stdinText, timeoutSec = DEFAULT_TIMEOUT_SEC, verbatim = false }) {
  const signal = requestSignal.getStore();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const resolvedBin = resolveBinary(bin);
    const isWin = process.platform === "win32";
    const needsCmdWrapper = isWin && /\.(cmd|bat)$/i.test(resolvedBin);

    const command = needsCmdWrapper ? process.env.ComSpec || "cmd.exe" : resolvedBin;
    const spawnArgs = needsCmdWrapper
      ? ["/d", "/s", "/c", [quoteCmdArg(resolvedBin), ...args.map(quoteCmdArg)].join(" ")]
      : args;

    const child = spawn(command, spawnArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWin,
      windowsVerbatimArguments: needsCmdWrapper || (isWin && verbatim),
    });

    const readStdout = captureStream(child.stdout);
    const readStderr = captureStream(child.stderr);
    let diagnostic = "";
    let timedOut = false;

    const effectiveTimeoutMs = Math.min(Math.max(Number(timeoutSec) || DEFAULT_TIMEOUT_SEC, 5), MAX_TIMEOUT_SEC) * 1000;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      terminateProcessTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, effectiveTimeoutMs);
    signal?.addEventListener("abort", stop, { once: true });

    // An early CLI exit or cancellation can close stdin before a long prompt drains.
    child.stdin.on("error", err => {
      if (!signal?.aborted && !timedOut) diagnostic += `\nstdin: ${err.message}`;
    });
    child.on("error", err => {
      diagnostic += `\nSpawn error: ${err.message}`;
    });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) return reject(signal.reason);
      const stdout = readStdout();
      const stderr = readStderr();
      resolve({
        exitCode: code ?? -1,
        stdout: stdout.text,
        stderr: stderr.text + diagnostic,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}
