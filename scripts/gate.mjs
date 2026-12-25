import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clampInt } from "./config.mjs";
import { loadProjectPolicy } from "./project-policy.mjs";
import { recordGateResult, recordRunCleaned, recordRunIntegrated } from "./runs.mjs";
import { runSubprocess } from "./subprocess.mjs";
import { cleanupWorktree } from "./worktrees.mjs";

const BASE_FILE = "council-base";
const OUTPUT_TAIL_CHARS = 4000;

function toPosixPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Simple zero-dependency glob matcher supporting *, **, and ? on POSIX paths.
 * A pattern ending in "/" matches everything under that directory.
 */
export function matchGlob(filePath, rawPattern) {
  const target = toPosixPath(filePath);
  let pattern = toPosixPath(rawPattern).trim();
  if (!pattern) return false;
  if (pattern.endsWith("/")) pattern += "**";

  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += "\\" + ch;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex).test(target);
}

function matchesAny(filePath, patterns) {
  return patterns.some((pat) => matchGlob(filePath, pat));
}

async function runGit(cwd, args, env, timeoutSec = 30) {
  return runSubprocess({ bin: "git", args, cwd, env, timeoutSec });
}

async function runShellCommand(command, cwd, timeoutSec) {
  const isWin = process.platform === "win32";
  const bin = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const args = isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command];
  const started = Date.now();
  const res = await runSubprocess({ bin, args, cwd, timeoutSec, verbatim: isWin });
  const duration_ms = Date.now() - started;
  return {
    command,
    ok: res.exitCode === 0 && !res.timedOut,
    exit_code: res.exitCode,
    timed_out: res.timedOut,
    duration_ms,
    stdout_tail: res.stdout ? res.stdout.slice(-OUTPUT_TAIL_CHARS) : "",
    stderr_tail: res.stderr ? res.stderr.slice(-OUTPUT_TAIL_CHARS) : "",
  };
}

async function gitCommitEnvIfUnset(cwd) {
  const [nameRes, emailRes] = await Promise.all([
    runGit(cwd, ["config", "user.name"]),
    runGit(cwd, ["config", "user.email"]),
  ]);
  const env = {};
  if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
    env.GIT_AUTHOR_NAME = "Council Workers";
    env.GIT_COMMITTER_NAME = "Council Workers";
  }
  if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
    env.GIT_AUTHOR_EMAIL = "council-workers@local";
    env.GIT_COMMITTER_EMAIL = "council-workers@local";
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

async function listChangedFilesSinceBase(workdir, baseCommitArg) {
  const probe = await runGit(workdir, ["rev-parse", "--show-toplevel"]);
  if (probe.exitCode !== 0 || !probe.stdout.trimEnd()) {
    throw new Error(probe.stderr.trim() || "Not a Git working tree");
  }
  const root = probe.stdout.trimEnd();
  const dirRes = await runGit(root, ["rev-parse", "--absolute-git-dir"]);
  if (dirRes.exitCode !== 0) throw new Error(dirRes.stderr.trim() || "Failed to locate git dir");
  const gitDir = dirRes.stdout.trimEnd();

  const branchRes = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.stdout.trim();

  const baseFile = path.join(gitDir, BASE_FILE);
  let base = baseCommitArg;
  if (base === undefined && fs.existsSync(baseFile)) {
    base = fs.readFileSync(baseFile, "utf8").trim();
  }
  if (base === undefined && branch.startsWith("council/")) {
    throw new Error("Missing Council worktree baseline. Supply base_commit from create_worktree.");
  }
  const resolved = await runGit(root, ["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{commit}`]);
  if (resolved.exitCode !== 0) {
    throw new Error(`Invalid base_commit '${base ?? "HEAD"}': ${resolved.stderr.trim()}`);
  }
  const base_commit = resolved.stdout.trim();

  const untrackedRes = await runGit(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const untracked = untrackedRes.exitCode === 0 ? untrackedRes.stdout.split("\0").filter(Boolean) : [];

  let tempDir;
  try {
    const env = { GIT_OPTIONAL_LOCKS: "0" };
    if (untracked.length) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "council-gate-idx-"));
      env.GIT_INDEX_FILE = path.join(tempDir, "index");
      const index = path.join(gitDir, "index");
      if (fs.existsSync(index)) fs.copyFileSync(index, env.GIT_INDEX_FILE);
      await runGit(root, ["add", "--intent-to-add", "--", "."], env);
    }
    const diffRes = await runGit(root, ["diff", "--name-only", "-z", base_commit, "--"], env);
    if (diffRes.exitCode !== 0) {
      throw new Error(`git diff --name-only failed: ${diffRes.stderr.trim()}`);
    }
    const files = [...new Set(diffRes.stdout.split("\0").filter(Boolean).map(toPosixPath))].sort();
    return { root, branch, base_commit, files };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function verifyWorktreeGate(args) {
  const workdir = path.resolve(args.workdir);
  if (!fs.existsSync(workdir)) {
    return { text: `workdir does not exist: ${workdir}`, isError: true };
  }

  let info;
  try {
    info = await listChangedFilesSinceBase(workdir, args.base_commit);
  } catch (err) {
    return { text: err.message, isError: true };
  }

  const loadedPolicy = loadProjectPolicy(info.root);
  const policy = loadedPolicy.policy;

  const owned_files = Array.isArray(args.owned_files) && args.owned_files.length > 0
    ? args.owned_files
    : policy?.owned_files ?? [];
  const forbidden_files = [
    ...new Set([
      ...(policy?.forbidden_files ?? []),
      ...(Array.isArray(args.forbidden_files) ? args.forbidden_files : []),
    ]),
  ];
  const commands = Array.isArray(args.commands)
    ? args.commands
    : policy?.verify_commands ?? [];

  const allowSpec = args.allow_spec_md !== false;
  const forbidden_violations = [];
  const out_of_scope_violations = [];

  for (const file of info.files) {
    if (allowSpec && file === "SPEC.md") continue;
    if (forbidden_files.length > 0 && matchesAny(file, forbidden_files)) {
      forbidden_violations.push(file);
    }
    if (owned_files.length > 0 && !matchesAny(file, owned_files)) {
      out_of_scope_violations.push(file);
    }
  }

  const boundaryOk = forbidden_violations.length === 0 && out_of_scope_violations.length === 0;
  const timeoutSec = clampInt(args.timeout_seconds, 5, 900, 180);
  const commandResults = [];
  for (const cmd of commands.slice(0, 10)) {
    commandResults.push(await runShellCommand(cmd, info.root, timeoutSec));
  }

  const commandsPassed = commandResults.filter((c) => c.ok).length;
  const commandsOk = commandsPassed === commandResults.length;
  const passed = boundaryOk && commandsOk;

  recordGateResult({
    workdir,
    passed,
    violations: forbidden_violations.length + out_of_scope_violations.length,
    commands_passed: commandsPassed,
    commands_total: commandResults.length,
    changed_files: info.files.length,
  });

  const payload = {
    passed,
    workdir,
    branch: info.branch,
    base_commit: info.base_commit,
    changed_files: info.files,
    boundary: {
      ok: boundaryOk,
      owned_files,
      forbidden_files,
      forbidden_violations,
      out_of_scope_violations,
    },
    commands: commandResults,
    project_policy_used: Boolean(policy),
    summary: passed
      ? `Gate PASSED (${info.files.length} changed file(s), ${commandsPassed}/${commandResults.length} command(s) passed).`
      : `Gate FAILED (${forbidden_violations.length} forbidden, ${out_of_scope_violations.length} out-of-scope, ${commandsPassed}/${commandResults.length} command(s) passed).`,
  };

  return {
    text: JSON.stringify(payload, null, 2),
    structuredContent: payload,
    isError: false,
  };
}

export async function integrateWorktree(args) {
  const repoDir = path.resolve(args.repo_dir);
  const wtPath = path.resolve(args.worktree_path);
  if (!fs.existsSync(repoDir)) return { text: `repo_dir does not exist: ${repoDir}`, isError: true };
  if (!fs.existsSync(wtPath)) return { text: `worktree_path does not exist: ${wtPath}`, isError: true };

  // 1. Validate worktree is a council/* branch
  const wtBranchRes = await runGit(wtPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const wtBranch = wtBranchRes.stdout.trim();
  if (wtBranchRes.exitCode !== 0 || !wtBranch.startsWith("council/")) {
    return { text: "worktree_path must be on a council/ branch. Integration refused.", isError: true };
  }

  // 2. Ensure main repo is clean before integrating
  const mainStatus = await runGit(repoDir, ["status", "--porcelain"]);
  if (mainStatus.exitCode !== 0) {
    return { text: `Failed to check repo_dir status: ${mainStatus.stderr.trim()}`, isError: true };
  }
  if (mainStatus.stdout.trim()) {
    return {
      text: "Main repo_dir has uncommitted changes. Commit or stash them before calling integrate_worktree.",
      isError: true,
    };
  }

  // 3. Check baseline commit drift
  const mainHeadRes = await runGit(repoDir, ["rev-parse", "HEAD"]);
  if (mainHeadRes.exitCode !== 0) {
    return { text: `Failed to resolve repo_dir HEAD: ${mainHeadRes.stderr.trim()}`, isError: true };
  }
  const preHead = mainHeadRes.stdout.trim();

  const wtGitDirRes = await runGit(wtPath, ["rev-parse", "--absolute-git-dir"]);
  const baseFile = wtGitDirRes.exitCode === 0 ? path.join(wtGitDirRes.stdout.trimEnd(), BASE_FILE) : "";
  const recordedBase = baseFile && fs.existsSync(baseFile) ? fs.readFileSync(baseFile, "utf8").trim() : null;
  const expectedBase = args.base_commit || recordedBase;

  if (expectedBase && preHead !== expectedBase && args.allow_moved_head !== true) {
    return {
      text: `Main repo HEAD (${preHead.slice(0, 8)}) has moved from worktree base_commit (${expectedBase.slice(0, 8)}). Re-verify or pass allow_moved_head=true.`,
      isError: true,
    };
  }

  // 4. Snapshot any uncommitted/untracked changes in the worktree onto its temporary council/* branch
  const wtStatus = await runGit(wtPath, ["status", "--porcelain"]);
  let snapshotted = false;
  if (wtStatus.exitCode === 0 && wtStatus.stdout.trim()) {
    const addRes = await runGit(wtPath, ["add", "-A"]);
    if (addRes.exitCode !== 0) {
      return { text: `Failed to stage worktree changes: ${addRes.stderr.trim()}`, isError: true };
    }
    const commitEnv = await gitCommitEnvIfUnset(wtPath);
    const snapRes = await runGit(
      wtPath,
      ["commit", "--no-verify", "-m", "council: snapshot reviewed worktree changes"],
      commitEnv,
    );
    if (snapRes.exitCode !== 0) {
      return { text: `Failed to snapshot worktree changes: ${snapRes.stderr.trim()}`, isError: true };
    }
    snapshotted = true;
  }

  // Verify there is actually something ahead of preHead to integrate
  const diffCheck = await runGit(repoDir, ["diff", "--stat", `${preHead}..${wtBranch}`]);
  if (diffCheck.exitCode === 0 && !diffCheck.stdout.trim()) {
    const payload = { integrated: false, no_changes: true, branch: wtBranch, message: "No changes to integrate." };
    return {
      text: JSON.stringify(payload, null, 2),
      structuredContent: payload,
      isError: false,
    };
  }

  // 5. Apply cleanly into main repo via squash merge
  const mergeRes = await runGit(repoDir, ["merge", "--squash", "--", wtBranch]);
  if (mergeRes.exitCode !== 0) {
    await runGit(repoDir, ["reset", "--merge"]);
    return {
      text: `Squash merge conflicted or failed (main repo restored cleanly, worktree preserved):\n${mergeRes.stderr || mergeRes.stdout}`,
      isError: true,
    };
  }

  let integratedCommit = null;
  if (typeof args.commit_message === "string" && args.commit_message.trim()) {
    const commitEnv = await gitCommitEnvIfUnset(repoDir);
    const commitRes = await runGit(repoDir, ["commit", "-m", args.commit_message.trim()], commitEnv);
    if (commitRes.exitCode !== 0) {
      await runGit(repoDir, ["reset", "--hard", preHead]);
      return {
        text: `git commit failed after squash merge (main repo restored cleanly, worktree preserved):\n${commitRes.stderr || commitRes.stdout}`,
        isError: true,
      };
    }
    const newHead = await runGit(repoDir, ["rev-parse", "HEAD"]);
    integratedCommit = newHead.stdout.trim();
  }

  // 6. Optional post-integration verification commands
  const loadedPolicy = loadProjectPolicy(repoDir);
  const verifyCommands = Array.isArray(args.verify_commands)
    ? args.verify_commands
    : args.skip_verify === true
      ? []
      : loadedPolicy.policy?.verify_commands ?? [];

  const timeoutSec = clampInt(args.timeout_seconds, 5, 900, 180);
  const verifyResults = [];
  for (const cmd of verifyCommands.slice(0, 10)) {
    verifyResults.push(await runShellCommand(cmd, repoDir, timeoutSec));
  }
  const verifyOk = verifyResults.every((r) => r.ok);

  if (!verifyOk) {
    const rollback = args.rollback_on_failure !== false;
    if (rollback) {
      await runGit(repoDir, ["reset", "--hard", preHead]);
    }
    const payload = {
      integrated: false,
      rolled_back: rollback,
      worktree_preserved: true,
      branch: wtBranch,
      verify_results: verifyResults,
    };
    return {
      text: JSON.stringify(payload, null, 2),
      structuredContent: payload,
      isError: true,
    };
  }

  // 7. Optional cleanup (only after verification passes AND changes were committed)
  let cleaned = false;
  let cleanupNote = null;
  if (args.cleanup === true) {
    if (!integratedCommit) {
      cleanupNote = "Skipped worktree cleanup because commit_message was not provided (changes remain staged in repo_dir).";
    } else {
      const cleanRes = await cleanupWorktree({
        repo_dir: repoDir,
        worktree_path: wtPath,
        branch_name: wtBranch,
        force: true,
      });
      if (!cleanRes.isError) {
        cleaned = true;
        recordRunCleaned({ worktree_path: wtPath });
      } else {
        cleanupNote = `Worktree cleanup warning: ${cleanRes.text}`;
      }
    }
  }

  recordRunIntegrated({ worktree_path: wtPath, commit: integratedCommit, cleaned });

  const payload = {
    integrated: true,
    repo_dir: repoDir,
    worktree_path: wtPath,
    branch: wtBranch,
    snapshotted_uncommitted: snapshotted,
    staged_only: !integratedCommit,
    commit: integratedCommit,
    verify_results: verifyResults,
    cleaned,
    ...(cleanupNote ? { cleanup_note: cleanupNote } : {}),
  };

  return {
    text: JSON.stringify(payload, null, 2),
    structuredContent: payload,
    isError: false,
  };
}
