import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { integrateWorktree, matchGlob, verifyWorktreeGate } from "../scripts/gate.mjs";
import { loadProjectPolicy } from "../scripts/project-policy.mjs";
import { resolveRoute } from "../scripts/routing.mjs";
import { listRunsAndOrphans, pruneOrphanWorktree } from "../scripts/runs.mjs";
import { cleanupWorktree, createWorktree } from "../scripts/worktrees.mjs";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-v26-repo-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
  fs.mkdirSync(path.join(dir, "src", "api"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "ui"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "api", "index.js"), "export const ok = true;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "ui", "app.css"), "body { margin: 0; }\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial commit");
  return dir;
}

test("matchGlob handles wildcards, double-star, trailing slash and Windows paths", () => {
  assert.equal(matchGlob("src\\ui\\app.css", "src/ui/**"), true);
  assert.equal(matchGlob("src/ui/nested/card.css", "src/ui/"), true);
  assert.equal(matchGlob("src/ui/nested/card.css", "**/*.css"), true);
  assert.equal(matchGlob("src/api/index.js", "src/api/*.js"), true);
  assert.equal(matchGlob("src/api/sub/index.js", "src/api/*.js"), false);
  assert.equal(matchGlob("src/api/index.js", "src/ui/**"), false);
  assert.equal(matchGlob("a/b.ts", "a/?.ts"), true);
});

test("loadProjectPolicy parses valid .council.json and tolerates malformed files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-policy-"));
  try {
    assert.equal(loadProjectPolicy(dir).found, false);

    fs.writeFileSync(
      path.join(dir, ".council.json"),
      JSON.stringify({
        verify_commands: ["node -e \"process.exit(0)\""],
        owned_files: ["src/api/**"],
        forbidden_files: ["src/ui/**"],
        min_tier: "L2",
      }),
      "utf8",
    );
    const ok = loadProjectPolicy(dir);
    assert.equal(ok.found, true);
    assert.equal(ok.policy.min_tier, "L2");
    assert.deepEqual(ok.policy.forbidden_files, ["src/ui/**"]);

    fs.writeFileSync(path.join(dir, ".council.json"), "{not json", "utf8");
    const bad = loadProjectPolicy(dir);
    assert.equal(bad.found, true);
    assert.equal(bad.policy, null);
    assert.match(bad.warning, /Invalid/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveRoute enforces .council.json min_tier over lower requests", () => {
  const config = {
    routing: {
      mode: "auto",
      l0_enabled: true,
      allow_per_work_order_override: true,
      selection: { mode: "off" },
      tiers: {
        L1: { advisory_mode: "light", advisory_tier: "flash", worker: "default", worker_model: "", codex_reasoning: "low", tribunal_mode: "light", tribunal_tier: "flash", max_rework_rounds: 1 },
        L2: { advisory_mode: "full", advisory_tier: "inherit", worker: "default", worker_model: "", codex_reasoning: "medium", tribunal_mode: "full", tribunal_tier: "inherit", max_rework_rounds: 2 },
        L3: { advisory_mode: "full", advisory_tier: "pro", worker: "default", worker_model: "", codex_reasoning: "high", tribunal_mode: "full", tribunal_tier: "pro", max_rework_rounds: 3 },
      },
    },
    worker: {
      default_worker: "codex",
      codex: { enabled: true, model: "" },
      codebuddy: { enabled: false, model: "" },
      dsh: { enabled: false, model: "" },
    },
    advisory: { members: [{ id: "a1", name: "A1", enabled: true, provider: "antigravity", model: "inherit" }] },
    tribunal: { max_rework_rounds: 2, members: [{ id: "j1", name: "J1", enabled: true, provider: "antigravity", model: "inherit" }] },
  };
  const health = { codex: { ok: true, status: "available" }, git: { ok: true } };
  const profile = { kind: "copy", domain: "docs", scope: "single_file", contract: "none", risk: "none", evidence: "confirmed", verification: "local" };
  const plan = resolveRoute(config, health, { tier: "L0", task_profile: profile }, {}, { min_tier: "L2", verify_commands: [] });
  assert.equal(plan.tier, "L2");
  assert.equal(plan.worker_tier, "L2");
  assert.equal(plan.assessment.fast_path, false);
  assert.equal(plan.tribunal.members.length, 1);
});

test("verifyWorktreeGate checks boundaries, .council.json and commands", async () => {
  const repo = makeTempRepo();
  let wtPath;
  let wtBranch;
  try {
    fs.writeFileSync(
      path.join(repo, ".council.json"),
      JSON.stringify({
        verify_commands: ["node -e \"process.exit(0)\""],
        owned_files: ["src/api/**"],
        forbidden_files: ["src/ui/**"],
      }),
      "utf8",
    );
    git(repo, "add", ".council.json");
    git(repo, "commit", "-m", "add policy");

    const created = await createWorktree({ repo_dir: repo, worker_name: "gate-test" });
    assert.equal(created.isError, false);
    const meta = JSON.parse(created.text);
    wtPath = meta.worktree_path;
    wtBranch = meta.branch_name;

    // Allowed edit + SPEC.md should pass
    fs.writeFileSync(path.join(wtPath, "SPEC.md"), "# Spec\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "src", "api", "helper.js"), "export const v = 1;\n", "utf8");
    const passRes = await verifyWorktreeGate({ workdir: wtPath });
    assert.equal(passRes.isError, false);
    assert.equal(passRes.structuredContent.passed, true);
    assert.equal(passRes.structuredContent.project_policy_used, true);

    // Touch forbidden UI file -> gate fails
    fs.writeFileSync(path.join(wtPath, "src", "ui", "app.css"), "body { color: red; }\n", "utf8");
    const forbidRes = await verifyWorktreeGate({ workdir: wtPath });
    assert.equal(forbidRes.structuredContent.passed, false);
    assert.deepEqual(forbidRes.structuredContent.boundary.forbidden_violations, ["src/ui/app.css"]);

    // Restore UI file, test failing verification command
    git(wtPath, "checkout", "--", "src/ui/app.css");
    const failCmdRes = await verifyWorktreeGate({
      workdir: wtPath,
      commands: ["node -e \"console.error('boom'); process.exit(2)\""],
    });
    assert.equal(failCmdRes.structuredContent.passed, false);
    assert.equal(failCmdRes.structuredContent.commands[0].exit_code, 2);
    assert.match(failCmdRes.structuredContent.commands[0].stderr_tail, /boom/);
  } finally {
    if (wtPath && fs.existsSync(wtPath)) {
      await cleanupWorktree({ repo_dir: repo, worktree_path: wtPath, branch_name: wtBranch, force: true });
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("integrateWorktree snapshots uncommitted/new files, rolls back on failed verify, and cleans up on pass", async () => {
  const repo = makeTempRepo();
  const baseHead = git(repo, "rev-parse", "HEAD");
  let wtPath;
  let wtBranch;
  try {
    const created = await createWorktree({ repo_dir: repo, worker_name: "int-test" });
    const meta = JSON.parse(created.text);
    wtPath = meta.worktree_path;
    wtBranch = meta.branch_name;

    fs.writeFileSync(path.join(wtPath, "src", "api", "new-file.js"), "export const answer = 42;\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "src", "api", "index.js"), "export const ok = 42;\n", "utf8");

    // 1. Dirty repo refusal
    fs.writeFileSync(path.join(repo, "dirty.txt"), "temp\n", "utf8");
    const dirtyRes = await integrateWorktree({ repo_dir: repo, worktree_path: wtPath });
    assert.equal(dirtyRes.isError, true);
    fs.unlinkSync(path.join(repo, "dirty.txt"));

    // 2. Failing post-integration verify rolls back main repo & preserves worktree
    const badVerify = await integrateWorktree({
      repo_dir: repo,
      worktree_path: wtPath,
      commit_message: "feat: bad test",
      verify_commands: ["node -e \"process.exit(1)\""],
      cleanup: true,
    });
    assert.equal(badVerify.isError, true);
    assert.equal(badVerify.structuredContent.rolled_back, true);
    assert.equal(git(repo, "rev-parse", "HEAD"), baseHead);
    assert.equal(fs.existsSync(wtPath), true);

    // 3. Passing verify commits and cleans up worktree + branch
    const good = await integrateWorktree({
      repo_dir: repo,
      worktree_path: wtPath,
      commit_message: "feat: add answer",
      verify_commands: ["node -e \"process.exit(0)\""],
      cleanup: true,
    });
    assert.equal(good.isError, false);
    assert.equal(good.structuredContent.integrated, true);
    assert.equal(good.structuredContent.cleaned, true);
    assert.ok(good.structuredContent.commit);
    assert.equal(fs.existsSync(wtPath), false);
    assert.equal(fs.existsSync(path.join(repo, "src", "api", "new-file.js")), true);
    wtPath = null;
  } finally {
    if (wtPath && fs.existsSync(wtPath)) {
      await cleanupWorktree({ repo_dir: repo, worktree_path: wtPath, branch_name: wtBranch, force: true });
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("pruneOrphanWorktree rejects paths outside council-worktrees root and listRunsAndOrphans works", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "council-outside-"));
  try {
    const refused = await pruneOrphanWorktree({ worktree_path: outside, confirm: true, force: true });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Refused/);

    const listed = await listRunsAndOrphans();
    assert.ok(Array.isArray(listed.runs));
    assert.ok(Array.isArray(listed.worktrees_on_disk));
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
