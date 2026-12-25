import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clampInt } from "./config.mjs";
import { recordRunCleaned, recordWorktreeCreated } from "./runs.mjs";
import { MAX_BUFFER_BYTES, runSubprocess } from "./subprocess.mjs";

async function runGit(cwd, args, timeoutSec = 30) {
  return runSubprocess({ bin: "git", args, cwd, timeoutSec });
}

async function checkedGit(cwd, args, env, allowTruncation = false) {
  const result = await runSubprocess({ bin: "git", cwd, args, env, timeoutSec: 30 });
  if (result.exitCode !== 0 || result.timedOut || (!allowTruncation && result.stdoutTruncated)) {
    const reason = result.timedOut ? "timed out" : result.stdoutTruncated ? "output truncated" : result.stderr.trim();
    throw new Error(`git ${args[0]} failed: ${reason || result.exitCode}`);
  }
  return result;
}

// Each linked worktree has its own Git directory, removed by git worktree remove.
const BASE_FILE = "council-base";

export async function collectGitSummary(workdir, includeFullDiff = false, maxDiffChars = 24000, baseCommit) {
  const probe = await runGit(workdir, ["rev-parse", "--show-toplevel"]);
  if (probe.exitCode !== 0 || !probe.stdout.trimEnd()) {
    return { isGitRepo: false, error: probe.stderr.trim() || "Not a Git working tree" };
  }

  const root = probe.stdout.trimEnd();
  const summary = { isGitRepo: true };
  let tempDir;
  try {
    const [dir, branch, status, untracked] = await Promise.all([
      checkedGit(root, ["rev-parse", "--absolute-git-dir"]),
      checkedGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
      checkedGit(root, ["status", "--short", "--untracked-files=all"], { GIT_OPTIONAL_LOCKS: "0" }),
      checkedGit(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
    ]);
    summary.branch = branch.stdout.trim();
    summary.statusShort = status.stdout.trimEnd();
    summary.untrackedFiles = untracked.stdout.split("\0").filter(Boolean);
    const gitDir = dir.stdout.trimEnd();
    const baseFile = path.join(gitDir, BASE_FILE);
    let base = baseCommit;
    if (base === undefined && fs.existsSync(baseFile)) {
      base = fs.readFileSync(baseFile, "utf8").trim();
    }
    if (base === undefined && summary.branch.startsWith("council/")) {
      throw new Error("Missing Council worktree baseline. Supply base_commit from create_worktree.");
    }
    const resolved = await checkedGit(root, ["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{commit}`]);
    summary.base_commit = resolved.stdout.trim();

    // Intent-to-add makes new files visible to diff without staging their contents.
    // Work only on a private copy so inspection never changes the worker's index.
    const env = { GIT_OPTIONAL_LOCKS: "0" };
    if (summary.untrackedFiles.length) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "council-index-"));
      env.GIT_INDEX_FILE = path.join(tempDir, "index");
      const index = path.join(gitDir, "index");
      if (fs.existsSync(index)) fs.copyFileSync(index, env.GIT_INDEX_FILE);
      await checkedGit(root, ["add", "--intent-to-add", "--", "."], env);
    }

    const diffArgs = ["--no-ext-diff", "--no-textconv", "--no-color", summary.base_commit, "--"];
    const stat = await checkedGit(root, ["diff", "--stat", ...diffArgs], env);
    summary.diffStat = stat.stdout.trimEnd();
    if (includeFullDiff) {
      const result = await checkedGit(root, ["diff", ...diffArgs], env, true);
      summary.diffTruncated = result.stdoutTruncated || result.stdout.length > maxDiffChars;
      summary.diff = result.stdout.slice(0, maxDiffChars);
      if (summary.diffTruncated) {
        summary.diff += `\n\n... [diff truncated at ${summary.diff.length} chars]`;
      }
    }
  } catch (err) {
    summary.error = err.message;
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return summary;
}

export async function createWorktree(args) {
  const repoDir = path.resolve(args.repo_dir);
  const safeName = String(args.worker_name).replace(/[^a-zA-Z0-9_-]/g, "-");
  const baseRef = args.base_ref || "HEAD";

  const headCheck = await runGit(repoDir, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]);
  if (headCheck.exitCode !== 0) {
    return {
      text: `Failed to resolve '${baseRef}' in '${repoDir}'. Ensure it is a Git repository with at least one commit.\n${headCheck.stderr}`,
      isError: true,
    };
  }

  const repoHash = crypto.createHash("sha1").update(repoDir).digest("hex").slice(0, 8);
  const stamp = Date.now().toString(36);
  const branchName = `council/${safeName}-${stamp}`;
  const worktreePath = path.join(os.tmpdir(), "council-worktrees", `${repoHash}-${safeName}-${stamp}`);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const baseCommit = headCheck.stdout.trim();
  const addRes = await runGit(repoDir, ["worktree", "add", "-b", branchName, worktreePath, baseCommit], 60);
  if (addRes.exitCode !== 0) {
    return {
      text: `git worktree add failed:\n${addRes.stderr || addRes.stdout}`,
      isError: true,
    };
  }

  try {
    const dir = await checkedGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    fs.writeFileSync(path.join(dir.stdout.trimEnd(), BASE_FILE), baseCommit + "\n", "utf8");
  } catch (err) {
    return {
      text: JSON.stringify({
        worktree_path: worktreePath,
        branch_name: branchName,
        base_commit: baseCommit,
        error: `Worktree created but could not record baseline: ${err.message}`,
      }),
      isError: true,
    };
  }
  const gitDirRes = await runGit(repoDir, ["rev-parse", "--absolute-git-dir"]);
  const runId = recordWorktreeCreated({
    repo_dir: repoDir,
    worker_name: safeName,
    worktree_path: worktreePath,
    branch_name: branchName,
    base_commit: baseCommit,
  });
  return {
    text: JSON.stringify(
      {
        run_id: runId,
        worktree_path: worktreePath,
        branch_name: branchName,
        base_commit: baseCommit,
        main_git_dir: gitDirRes.stdout.trim(),
      },
      null,
      2,
    ),
    isError: false,
  };
}

export async function inspectWorktreeDiff(args) {
  const workdir = path.resolve(args.workdir);
  if (!fs.existsSync(workdir)) {
    return { text: `workdir does not exist: ${workdir}`, isError: true };
  }
  const maxChars = clampInt(args.max_diff_chars, 1, MAX_BUFFER_BYTES, 24000);
  const summary = await collectGitSummary(workdir, true, maxChars, args.base_commit);
  return { text: JSON.stringify(summary, null, 2), isError: Boolean(summary.error) };
}

export async function cleanupWorktree(args) {
  const repoDir = path.resolve(args.repo_dir);
  const wtPath = path.resolve(args.worktree_path);
  const force = args.force === true;
  const branch = await runGit(wtPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branch.stdout.trim();
  if (branch.exitCode !== 0 || !currentBranch.startsWith("council/") ||
      (args.branch_name && args.branch_name !== currentBranch)) {
    return { text: "Expected the matching council/ worktree branch. Nothing removed.", isError: true };
  }
  // Check before removing the checkout, so a failed merge leaves the worker resumable.
  if (!force && args.branch_name) {
    const merged = await runGit(repoDir, ["merge-base", "--is-ancestor", `refs/heads/${currentBranch}`, "HEAD"]);
    if (merged.exitCode !== 0) {
      return {
        text: merged.stderr.trim() || `Branch ${currentBranch} has not been merged into the main checkout. Nothing removed.`,
        isError: true,
      };
    }
  }
  const removeArgs = ["worktree", "remove"];
  if (force) removeArgs.push("--force");
  removeArgs.push(wtPath);

  const remRes = await runGit(repoDir, removeArgs, 30);
  if (remRes.exitCode !== 0) {
    return {
      text: `git worktree remove failed:\n${remRes.stderr || remRes.stdout}`,
      isError: true,
    };
  }

  let branchDeleted = null;
  if (args.branch_name) {
    const delRes = await runGit(repoDir, ["branch", force ? "-D" : "-d", "--", currentBranch], 15);
    branchDeleted = delRes.exitCode === 0 ? true : delRes.stderr.trim() || "Branch deletion failed";
  }

  recordRunCleaned({ worktree_path: wtPath });

  return {
    text: JSON.stringify({ removed: wtPath, branchDeleted }, null, 2),
    isError: typeof branchDeleted === "string",
  };
}
