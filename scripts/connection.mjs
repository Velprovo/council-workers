import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adapters } from "./adapters/index.mjs";
import { readSavedConfig } from "./config.mjs";
import { probeCli } from "./health.mjs";
import { execute } from "./workers.mjs";

const active = new Set();
const prompt = "Connectivity check. Do not call any tools, read files or perform actions. Reply only with COUNCIL_OK.";
const messages = {
  connected: "模型已返回预期响应。",
  auth_missing: "请先登录 CLI 或配置凭据。",
  auth_failed: "凭据被拒绝或已过期，请重新登录或检查密钥。",
  model_unavailable: "模型不存在或无访问权限，请检查模型 ID 和账号授权。",
  rate_limited: "额度不足或请求过于频繁，请检查用量或稍后重试。",
  network_error: "无法连接服务，请检查网络、代理和服务地址。",
  timeout: "请求超时，请稍后重试。",
  unexpected_reply: "未收到预期回复，无法确认模型是否可用。",
  cli_error: "CLI 执行失败，请检查本机安装和配置。",
  busy: "该引擎正在测试，请稍后再试。",
  changed: "配置已变化，请刷新面板后重试。",
};

// Match known diagnostics locally. No provider output, credentials, session or
// temporary directory information should cross the connection-test boundary.
export function connectionStatus({ res, parsed }) {
  if (res.timedOut) return "timeout";
  if (res.stdoutTruncated) return "unexpected_reply";
  const failed = res.exitCode !== 0 || parsed.errors?.length;
  if (!failed && parsed.finalText?.trim() === "COUNCIL_OK") return "connected";
  const diagnostic = [res.stderr, res.stdout, ...(parsed.errors ?? [])].join("\n");
  if (/missing_credential|authentication required|not logged in|please (?:log|sign) in|未登录|未配置密钥/i.test(diagnostic)) return "auth_missing";
  if (/invalid[_ -]?(?:api[_ -]?key|token)|unauthorized|authentication failed|token expired|\b401\b|认证失败/i.test(diagnostic)) return "auth_failed";
  if (/insufficient[_ ](?:quota|balance)|rate[_ ]limit|too many requests|\b(?:402|429)\b|余额不足|额度不足/i.test(diagnostic)) return "rate_limited";
  if (/model[_ -]?(?:not[_ -]?found|unavailable)|model.{0,100}(?:not supported|does not exist|not available|not allowed)|access to (?:the )?model|unknown model|模型不可用|无权访问模型/i.test(diagnostic)) return "model_unavailable";
  if (/forbidden|\b403\b|permission denied by server/i.test(diagnostic)) return "auth_failed";
  if (/timed? ?out|ETIMEDOUT|超时/i.test(diagnostic)) return "timeout";
  if (/ECONN|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|network error|fetch failed|connection failed|网络错误/i.test(diagnostic)) return "network_error";
  return failed ? "cli_error" : "unexpected_reply";
}

export async function testConnection({ provider, expected_model, expected_stored_auth }) {
  const started = Date.now();
  const finish = (status, note = messages[status]) => ({
    provider, status, ok: status === "connected", note,
    checkedAt: new Date().toISOString(), durationMs: Date.now() - started,
  });
  if (active.has(provider)) return finish("busy");
  const config = readSavedConfig();
  const worker = config.worker[provider];
  if (expected_model !== worker.model || (provider === "dsh" && expected_stored_auth !== worker.use_stored_auth)) {
    return finish("changed");
  }
  active.add(provider);
  let dir;
  try {
    const probe = await probeCli(provider, config);
    if (!probe.ok) return finish(probe.status, probe.note);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-connect-"));
    const command = adapters[provider].panelistCommand({
      config: worker, model: worker.model, reasoning: worker.reasoning_effort,
    });
    if (provider === "codex") command.args.splice(1, 0, "--ephemeral");
    if (provider === "codebuddy") command.args.push("--tools", "", "--strict-mcp-config");
    const result = await execute(provider, command, dir, prompt, 60);
    return finish(connectionStatus(result));
  } catch {
    return finish("cli_error");
  } finally {
    active.delete(provider);
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
