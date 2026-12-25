import fs from "node:fs";
import path from "node:path";
import { adapters } from "./adapters/index.mjs";
import {
  CODEX_REASONING, EXTERNAL_PANEL_PROVIDERS, cleanString, pickEnum, readSavedConfig,
} from "./config.mjs";
import { issueReceipt } from "./model-data.mjs";
import { WORKER_IDS } from "./routing.mjs";
import { recordWorkerActivity } from "./runs.mjs";
import { runSubprocess } from "./subprocess.mjs";
import { collectGitSummary } from "./worktrees.mjs";

const DEFAULT_PANELIST_TIMEOUT_SEC = 300;

export async function execute(provider, command, workdir, prompt, timeoutSec) {
  const { prepareCommand } = adapters[provider];
  let prepared;
  try {
    prepared = prepareCommand ? await prepareCommand(command, workdir) : command;
  } catch (err) {
    return { res: { exitCode: -1, timedOut: false }, parsed: { finalText: null, errors: [err.message] } };
  }
  let res;
  try {
    res = await runSubprocess({
      bin: provider,
      args: prepared.args,
      cwd: workdir,
      stdinText: prompt,
      timeoutSec,
    });
  } finally {
    prepared.cleanup?.();
  }
  const parsed = adapters[provider].parseOutput(res.stdout, res.stderr);
  if (res.stdoutTruncated) {
    (parsed.errors ??= []).push(`${adapters[provider].label} output was truncated. Inspect the worktree before retrying.`);
  }
  if (res.exitCode === 0 && !res.timedOut && !parsed.errors?.length && !parsed.finalText?.trim()) {
    parsed.errors = [`${adapters[provider].label} returned an empty response.`];
  }
  return { res, parsed };
}

export async function runWorker(provider, args) {
  const workdir = path.resolve(args.workdir);
  if (!fs.existsSync(workdir)) {
    return { text: `workdir does not exist: ${workdir}`, isError: true };
  }
  const saved = readSavedConfig();
  const cfg = saved.worker[provider];
  const adapter = adapters[provider];
  if (!cfg.enabled) return { text: `${adapter.label} worker is disabled`, isError: true };

  const model = cleanString(args.model, "") || cfg.model;
  const directoryArgs = Array.isArray(args.add_dirs)
    ? args.add_dirs.flatMap(dir => ["--add-dir", path.resolve(dir)])
    : [];
  const command = adapter.workerCommand({ options: args, config: cfg, model, directoryArgs });
  const timeoutSec = args.timeout_seconds ?? cfg.timeout_seconds;
  const started = Date.now();
  const { res, parsed } = await execute(provider, command, workdir, args.task, timeoutSec);
  const duration = Date.now() - started;
  const gitSummary = await collectGitSummary(workdir);
  // JSON omits unsupported fields, preserving each CLI's existing response shape.
  const output = {
    worker: provider,
    model: model || "(default)",
    sandbox: command.sandbox,
    workdir,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    session_id: parsed.sessionId,
    turn_reason: parsed.turnReason,
    final_answer: parsed.finalText,
    tool_calls_count: parsed.toolCallsCount,
    tool_calls_preview: parsed.toolCallsPreview,
    usage: parsed.usage,
    errors: parsed.errors,
    stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
    git: gitSummary,
  };
  const failed = res.exitCode !== 0 || res.timedOut || (parsed.errors?.length ?? 0) > 0;
  const changedFiles = gitSummary?.isGitRepo && typeof gitSummary.statusShort === "string"
    ? gitSummary.statusShort.split(/\r?\n/).filter(Boolean).length
    : undefined;
  recordWorkerActivity({
    workdir,
    provider,
    model: model || "",
    session_id: parsed.sessionId,
    ok: !failed,
    changed_files: changedFiles,
  });
  if (!failed && args.rating_tier && !args.session_id && !args.continue_latest && saved.routing.mode === "auto") {
    const effort = provider === "codex" ? args.reasoning_effort ?? cfg.reasoning_effort : "";
    try {
      output.rating_receipt = issueReceipt(saved.routing.selection, { worker: provider, model, effort }, args.rating_tier, duration);
    } catch {
      // A failed receipt must never turn a completed edit into a retry.
      output.rating_warning = "无法写入验收凭据，请检查本地评分数据目录";
    }
  }
  return { text: JSON.stringify(output, null, 2), isError: failed };
}

function parseTribunalVerdict(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Missing tribunal verdict");
  // Only accept plain JSON or the final JSON fence. Never fall back to earlier examples.
  const reply = text.trim();
  const fence = [...reply.matchAll(/^[ \t]*```json\s*/gim)].at(-1);
  let body = reply;
  if (fence) {
    if (!reply.endsWith("```")) throw new Error("Expected a complete final JSON block");
    body = reply.slice(fence.index + fence[0].length, -3).trim();
  }
  const verdict = JSON.parse(body);
  const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
  if (!["PASS", "REJECT"].includes(verdict?.verdict) ||
      !nonEmpty(verdict.summary) || !Array.isArray(verdict.issues)) {
    throw new Error("Expected verdict, summary and issues");
  }
  for (const issue of verdict.issues) {
    if (![...WORKER_IDS, "integration"].includes(issue?.worker) ||
        !["blocker", "major", "minor"].includes(issue.severity) ||
        !nonEmpty(issue.location) || !nonEmpty(issue.description) || !nonEmpty(issue.fix_suggestion)) {
      throw new Error("Invalid tribunal issue");
    }
    if (verdict.verdict === "PASS" && issue.severity !== "minor") {
      throw new Error("PASS conflicts with blocker or major issues");
    }
  }
  if (verdict.verdict === "REJECT" && !verdict.issues.length) {
    throw new Error("REJECT requires actionable issues");
  }
  return verdict;
}

function buildPanelistPrompt(stage, member, userPrompt) {
  const headerLines = [];
  if (member) {
    headerLines.push(`你的角色：【${member.name}】`);
    if (member.focus) {
      headerLines.push(`职责与关注点：${member.focus}`);
    }
  }
  headerLines.push("重要约束：你处于【只读评审/参谋模式】，严禁修改、创建或删除任何文件，也不要执行写入型命令。");
  if (stage === "tribunal") {
    headerLines.push(
      "反过度设计护栏：只报告真实、有代码依据的缺陷（逻辑 Bug、SPEC 契约/字段不一致、并发或失败回滚死角、越界改动禁止修改的文件/前端样式、安全或测试缺口）。严禁没病找病或提倡无根据的过度设计/重构；每条 blocker/major 逻辑缺陷必须写明具体的复现输入或触发条件，便于力工按“先红后绿”补单测并打最小补丁。",
    );
    headerLines.push(
      '请在回复末尾附上一个 ```json 代码块，严格包含以下字段：{"verdict":"PASS"|"REJECT","summary":"简明结论","issues":[{"worker":"codebuddy"|"codex"|"dsh"|"integration","severity":"blocker"|"major"|"minor","location":"文件路径与行号","description":"问题描述（含复现场景）","fix_suggestion":"最小修复与单测建议"}]}。存在 blocker 或 major 问题时必须 REJECT。REJECT 必须列出具体问题及其位置。',
    );
  }
  return `${headerLines.join("\n")}\n\n---\n\n${userPrompt}`;
}

export async function runPanelist(args) {
  const stage = args.stage === "tribunal" ? "tribunal" : "advisory";
  const workdir = path.resolve(args.workdir);
  if (!fs.existsSync(workdir)) {
    return { text: `workdir does not exist: ${workdir}`, isError: true };
  }

  const fullCfg = readSavedConfig();
  const roster = stage === "tribunal" ? fullCfg.tribunal.members : fullCfg.advisory.members;
  const member = args.member_id ? roster.find((m) => m.id === args.member_id) : null;
  if (args.member_id && !member?.enabled) {
    return { text: `Unknown or disabled ${stage} member: ${args.member_id}`, isError: true };
  }

  const provider = args.provider || member?.provider;
  if (!EXTERNAL_PANEL_PROVIDERS.includes(provider)) {
    return {
      text: `Invalid or non-external provider '${provider}'. run_council_panelist only runs external CLIs (${EXTERNAL_PANEL_PROVIDERS.join(", ")}); 'antigravity' members run via run_workflow / invoke_subagent.`,
      isError: true,
    };
  }

  const memberModel = member && member.provider === provider ? member.model : "";
  const fallbackModel = fullCfg.worker[provider]?.model || "";
  const model = cleanString(args.model, "") || cleanString(memberModel, "") || fallbackModel;
  const timeoutSec = args.timeout_seconds ?? DEFAULT_PANELIST_TIMEOUT_SEC;
  const fullPrompt = buildPanelistPrompt(stage, member, args.prompt);

  const config = fullCfg.worker[provider];
  const effectiveReasoning = args.reasoning_effort !== undefined
    ? pickEnum(args.reasoning_effort, CODEX_REASONING, "")
    : config.reasoning_effort;
  // Use an explicit read-only argument set. Worker-only options never reach a panelist.
  const command = adapters[provider].panelistCommand({ model, config, reasoning: effectiveReasoning });
  const { res, parsed } = await execute(provider, command, workdir, fullPrompt, timeoutSec);

  const errors = parsed.errors ?? [];
  let parsedVerdict = null;
  if (stage === "tribunal") {
    if (res.exitCode === 0 && !res.timedOut && errors.length === 0) {
      try {
        parsedVerdict = parseTribunalVerdict(parsed.finalText);
      } catch (err) {
        errors.push(`Invalid tribunal verdict: ${err.message}`);
      }
    }
  }
  const output = {
    stage,
    member_id: member?.id ?? args.member_id ?? null,
    member_name: member?.name ?? `${provider} panelist`,
    provider,
    model: model || "(default)",
    ...(command.reasoning ? { reasoning_effort: command.reasoning } : {}),
    read_only: true,
    workdir,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    final_answer: parsed.finalText,
    ...(stage === "tribunal" ? { parsed_verdict: parsedVerdict } : {}),
    errors,
    stderr_tail: res.stderr ? res.stderr.slice(-3000) : "",
  };

  const failed = res.exitCode !== 0 || res.timedOut || errors.length > 0;
  return { text: JSON.stringify(output, null, 2), isError: failed };
}
