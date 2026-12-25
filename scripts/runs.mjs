import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_PATH } from "./config.mjs";
import { runSubprocess } from "./subprocess.mjs";
import { cleanupWorktree } from "./worktrees.mjs";

export const RUNS_PATH = path.join(path.dirname(CONFIG_PATH), "runs.json");
const MAX_RUNS = 100;
export const WORKTREES_ROOT = path.join(os.tmpdir(), "council-worktrees");

function normPath(p) {
  if (!p) return "";
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideWorktreesRoot(targetPath) {
  const root = normPath(WORKTREES_ROOT);
  const candidate = normPath(targetPath);
  return candidate.startsWith(root + path.sep) && candidate.length > root.length + 1;
}

function readLedger() {
  try {
    if (fs.existsSync(RUNS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(RUNS_PATH, "utf8"));
      if (parsed && Array.isArray(parsed.runs)) {
        return { version: 1, runs: parsed.runs.slice(0, MAX_RUNS) };
      }
    }
  } catch {
    // Corrupted runs ledger should never block work; treat as empty.
  }
  return { version: 1, runs: [] };
}

function writeLedger(ledger) {
  try {
    fs.mkdirSync(path.dirname(RUNS_PATH), { recursive: true });
    const trimmed = { version: 1, runs: (ledger.runs || []).slice(0, MAX_RUNS) };
    const tmp = `${RUNS_PATH}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, RUNS_PATH);
  } catch {
    // Non-fatal: run tracking is observational metadata.
  }
}

function findRunByWorkdir(ledger, workdir) {
  const key = normPath(workdir);
  if (!key) return null;
  return ledger.runs.find((r) => normPath(r.worktree_path) === key) || null;
}

export function recordWorktreeCreated({ repo_dir, worker_name, worktree_path, branch_name, base_commit }) {
  const ledger = readLedger();
  const now = new Date().toISOString();
  const entry = {
    id: `run_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    repo_dir: path.resolve(repo_dir),
    repo_name: path.basename(path.resolve(repo_dir)),
    worker_name: String(worker_name || "worker").slice(0, 64),
    worktree_path: path.resolve(worktree_path),
    branch_name: String(branch_name || ""),
    base_commit: String(base_commit || ""),
    status: "created",
    provider: null,
    model: null,
    session_id: null,
    changed_files: 0,
    gate: null,
    created_at: now,
    updated_at: now,
  };
  ledger.runs.unshift(entry);
  writeLedger(ledger);
  return entry.id;
}

export function recordWorkerActivity({ workdir, provider, model, session_id, ok, changed_files }) {
  const ledger = readLedger();
  const run = findRunByWorkdir(ledger, workdir);
  if (!run) return;
  run.provider = provider || run.provider;
  if (model !== undefined) run.model = model;
  if (session_id) run.session_id = session_id;
  if (typeof changed_files === "number") run.changed_files = changed_files;
  run.status = ok ? "worked" : "worker_failed";
  run.updated_at = new Date().toISOString();
  writeLedger(ledger);
}

export function recordGateResult({ workdir, passed, violations, commands_passed, commands_total, changed_files }) {
  const ledger = readLedger();
  const run = findRunByWorkdir(ledger, workdir);
  if (!run) return;
  if (typeof changed_files === "number") run.changed_files = changed_files;
  run.gate = {
    passed: Boolean(passed),
    violations: Number(violations) || 0,
    commands_passed: Number(commands_passed) || 0,
    commands_total: Number(commands_total) || 0,
    checked_at: new Date().toISOString(),
  };
  run.status = passed ? "gate_passed" : "gate_failed";
  run.updated_at = new Date().toISOString();
  writeLedger(ledger);
}

export function recordRunIntegrated({ worktree_path, commit, cleaned }) {
  const ledger = readLedger();
  const run = findRunByWorkdir(ledger, worktree_path);
  if (!run) return;
  run.integrated_commit = commit || null;
  run.status = cleaned ? "cleaned" : "integrated";
  run.updated_at = new Date().toISOString();
  writeLedger(ledger);
}

export function recordRunCleaned({ worktree_path }) {
  const ledger = readLedger();
  const run = findRunByWorkdir(ledger, worktree_path);
  if (!run) return;
  run.status = "cleaned";
  run.updated_at = new Date().toISOString();
  writeLedger(ledger);
}

async function inspectDiskWorktree(wtPath) {
  let branch_name = "";
  let dirty = false;
  let repo_dir = "";
  let valid_git = false;

  const [br, st, common] = await Promise.all([
    runSubprocess({ bin: "git", args: ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd: wtPath, timeoutSec: 10 }),
    runSubprocess({ bin: "git", args: ["status", "--porcelain"], cwd: wtPath, timeoutSec: 10 }),
    runSubprocess({ bin: "git", args: ["rev-parse", "--git-common-dir"], cwd: wtPath, timeoutSec: 10 }),
  ]);

  if (br.exitCode === 0) {
    branch_name = br.stdout.trim();
    valid_git = true;
  }
  if (st.exitCode === 0) {
    dirty = Boolean(st.stdout.trim());
  }
  if (common.exitCode === 0 && common.stdout.trim()) {
    const commonDir = path.resolve(wtPath, common.stdout.trim());
    if (path.basename(commonDir).toLowerCase() === ".git") {
      repo_dir = path.dirname(commonDir);
    }
  }

  let mtime = null;
  try {
    mtime = fs.statSync(wtPath).mtime.toISOString();
  } catch {
    // ignore
  }

  return { branch_name, dirty, repo_dir, valid_git, mtime };
}

export async function listRunsAndOrphans() {
  const ledger = readLedger();
  const runsByPath = new Map();
  const enrichedRuns = ledger.runs.map((r) => {
    const exists_on_disk = Boolean(r.worktree_path && fs.existsSync(r.worktree_path));
    const item = { ...r, exists_on_disk };
    runsByPath.set(normPath(r.worktree_path), item);
    return item;
  });

  const orphans = [];
  if (fs.existsSync(WORKTREES_ROOT)) {
    let entries = [];
    try {
      entries = fs.readdirSync(WORKTREES_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      entries = [];
    }

    const inspected = await Promise.all(
      entries.slice(0, 40).map(async (dirent) => {
        const fullPath = path.join(WORKTREES_ROOT, dirent.name);
        const info = await inspectDiskWorktree(fullPath);
        const tracked = runsByPath.get(normPath(fullPath)) || null;
        return {
          folder_name: dirent.name,
          worktree_path: fullPath,
          branch_name: info.branch_name || tracked?.branch_name || "",
          repo_dir: info.repo_dir || tracked?.repo_dir || "",
          repo_name: tracked?.repo_name || (info.repo_dir ? path.basename(info.repo_dir) : ""),
          dirty: info.dirty,
          valid_git: info.valid_git,
          mtime: info.mtime,
          tracked_run_id: tracked?.id || null,
          tracked_status: tracked?.status || "untracked",
        };
      }),
    );

    for (const item of inspected) {
      orphans.push(item);
    }
  }

  return {
    runs_path: RUNS_PATH,
    worktrees_root: WORKTREES_ROOT,
    checked_at: new Date().toISOString(),
    runs: enrichedRuns.slice(0, 30),
    worktrees_on_disk: orphans,
  };
}

export async function pruneOrphanWorktree(args) {
  const wtPath = path.resolve(args.worktree_path);
  const force = args.force === true;

  if (!isInsideWorktreesRoot(wtPath)) {
    return {
      text: `Refused: worktree_path must be inside ${WORKTREES_ROOT}.`,
      structuredContent: { ok: false, error: `Refused: worktree_path must be inside ${WORKTREES_ROOT}.` },
      isError: true,
    };
  }
  if (!fs.existsSync(wtPath)) {
    recordRunCleaned({ worktree_path: wtPath });
    const payload = { ok: true, removed: wtPath, note: "Directory already absent." };
    return {
      text: JSON.stringify(payload, null, 2),
      structuredContent: payload,
      isError: false,
    };
  }

  const info = await inspectDiskWorktree(wtPath);
  const repoDir = args.repo_dir ? path.resolve(args.repo_dir) : info.repo_dir;

  if (info.valid_git && repoDir && fs.existsSync(repoDir)) {
    const res = await cleanupWorktree({
      repo_dir: repoDir,
      worktree_path: wtPath,
      branch_name: info.branch_name && info.branch_name.startsWith("council/") ? info.branch_name : undefined,
      force,
    });
    if (!res.isError) {
      recordRunCleaned({ worktree_path: wtPath });
      const parsed = JSON.parse(res.text);
      return {
        text: res.text,
        structuredContent: { ok: true, ...parsed },
        isError: false,
      };
    }
    return {
      text: res.text,
      structuredContent: { ok: false, error: res.text },
      isError: true,
    };
  }

  // Non-git or parent repo deleted: require explicit force=true to remove dead folder.
  if (!force) {
    const msg = "Worktree is detached from a valid parent Git repo. Pass force=true to remove the orphan directory.";
    return { text: msg, structuredContent: { ok: false, error: msg }, isError: true };
  }
  fs.rmSync(wtPath, { recursive: true, force: true });
  recordRunCleaned({ worktree_path: wtPath });
  const payload = { ok: true, removed: wtPath, branchDeleted: null, orphanRemoved: true };
  return { text: JSON.stringify(payload, null, 2), structuredContent: payload, isError: false };
}
