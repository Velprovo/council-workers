import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { adapters } from "./adapters/index.mjs";
import { readSavedConfig } from "./config.mjs";
import { resolveBinary, runSubprocess } from "./subprocess.mjs";
import { WORKER_IDS } from "./routing.mjs";

function hasDeepSeekKey(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024 || !util.parseEnv) return false;
    return Boolean(util.parseEnv(fs.readFileSync(file, "utf8")).DEEPSEEK_API_KEY?.trim());
  } catch {
    return false;
  }
}

export async function probeCli(bin, config) {
  const run = args => runSubprocess({ bin, args, timeoutSec: 12 });
  const version = await run(["--version"]);
  const info = { bin: resolveBinary(bin), version: "" };
  if (bin === "codex") {
    info.hasOpenAiKeyEnv = Boolean(process.env.OPENAI_API_KEY?.trim());
    info.codexAuthFileExists = fs.existsSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json"));
  } else if (bin === "codebuddy") {
    info.hasCodeBuddyKeyEnv = Boolean(process.env.CODEBUDDY_API_KEY?.trim());
    info.hasCodeBuddyTokenEnv = Boolean(process.env.CODEBUDDY_AUTH_TOKEN?.trim());
  } else if (bin === "dsh") {
    info.hasDeepSeekApiKeyEnv = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
    const envFile = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), ".env");
    info.dshHomeEnvFileExists = fs.existsSync(envFile);
    info.hasDeepSeekKeyFile = info.dshHomeEnvFileExists && hasDeepSeekKey(envFile);
  }
  const result = (status, note, auth) => ({ ...info, ok: status === "available", status, note, auth });
  if (version.timedOut) return result("timeout", "版本检测超时。");
  if (version.exitCode !== 0) {
    return version.stderr.includes("ENOENT")
      ? result("missing", "未找到可执行文件。")
      : result("startup_failed", "版本检测失败，请检查本机安装。");
  }
  info.version = (version.stdout.trim() || version.stderr.trim()).split(/\r?\n/)[0];
  if (bin === "git") return result("available");

  const { probe } = adapters[bin];
  const help = await run(probe.args);
  if (help.timedOut) return result("timeout", "启动检测超时。");
  if (help.exitCode !== 0 || !probe.flags.every(flag => (help.stdout + help.stderr).includes(flag))) {
    return result("startup_failed", `已安装，但工作入口检测失败，请检查 ${bin} ${probe.args.join(" ")}。`);
  }

  // Login checks and environment hints are local only. Never return their raw output.
  if (bin === "codex") {
    const login = await run(["login", "status"]);
    if (login.timedOut) return result("timeout", "登录状态检测超时。");
    if (login.exitCode === 0) {
      const status = login.stdout + login.stderr;
      const source = /chatgpt/i.test(status) ? "ChatGPT" : /api key/i.test(status) ? "API Key" : "Codex";
      return result("available", `${source} 已登录`, "signed_in");
    }
    if (info.hasOpenAiKeyEnv) return result("available", "已检测到 OPENAI_API_KEY", "credential");
    return result("auth_missing", "请运行 codex login 登录。", "missing");
  }
  if (bin === "dsh") {
    if (info.hasDeepSeekApiKeyEnv) return result("available", "已检测到 DEEPSEEK_API_KEY", "credential");
    if (info.hasDeepSeekKeyFile) return result("available", "已在 DSH .env 中检测到密钥", "credential");
    if (config.worker.dsh.use_stored_auth) return result("available", "已启用桌面登录态，需测试确认", "stored");
    return result("auth_missing", "请配置 DEEPSEEK_API_KEY 或启用桌面登录态。", "missing");
  }
  if (info.hasCodeBuddyKeyEnv || info.hasCodeBuddyTokenEnv) {
    return result("available", info.hasCodeBuddyKeyEnv ? "已检测到 CODEBUDDY_API_KEY" : "已检测到 CODEBUDDY_AUTH_TOKEN", "credential");
  }
  return result("available", "未发现环境变量凭据，需测试确认账号登录状态。", "unknown");
}

export async function collectWorkersHealth(config = readSavedConfig()) {
  const ids = [...WORKER_IDS, "git"];
  const checks = await Promise.all(ids.map(async id => [id, await probeCli(id, config)]));
  return { checkedAt: new Date().toISOString(), ...Object.fromEntries(checks) };
}
