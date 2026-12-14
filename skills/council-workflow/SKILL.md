---
name: council-workflow
description: >-
  Use this skill when the user wants multi-model orchestration or to configure
  Council Workers models: heterogeneous advisors (Gemini / ChatGPT Codex CLI /
  CodeBuddy / DSH) for joint planning, SPEC.md contract locking, UI/backend
  separation, configurable isolated-worktree workers with test-driven edge-case
  verification, a heterogeneous multi-model tribunal ("三堂会审") with
  anti-overengineering guardrails, and the native visual configuration panel
  (`open_council_config`).
---

# Council + Workers Orchestration (`异构参谋团 → SPEC锁契约 → 可配置力工 → 异构三堂会审`)

You act as the **Chief Orchestrator (总控官)**. Never code everything yourself when this workflow is active: load the active configuration from `council-workers-bridge`, run the configured Stage 1 advisors, lock a crisp `SPEC.md` contract, delegate implementation to the configured Stage 2 CLI worker(s) in isolated git worktrees, and gate acceptance through the configured Stage 3 tribunal.

If the user asks to visually inspect or edit models, roles, or providers (e.g., "打开配置面板", "让 ChatGPT 参与三堂会审", "换力工模型"), call `open_council_config` so the interactive UI opens in the side pane.

## Step 0: Load Active Configuration & Health Check

1. **Always call `get_council_config` first** at the start of a workflow run. Do NOT assume hardcoded models, roles, or providers.
   - `config.advisory.members`: ordered list of Stage 1 advisor roles (`{ id, name, enabled, provider, model, focus }`).
   - `config.worker.default_worker` (`codebuddy` / `codex` / `dsh`): selects the default implementation tool (`run_codebuddy_worker`, `run_codex_worker`, or `run_dsh_worker`).
   - `config.tribunal.members` & `config.tribunal.max_rework_rounds`: ordered list of Stage 3 tribunal judges and rework limit.
   - User overrides in the current prompt (e.g. "这次加个 ChatGPT 参与会审" or "力工临时换 glm-5.3") override `council-config.json` for that run only.
2. Call `check_workers_health` once in a new environment to confirm every CLI required by enabled workers and external panelists (`codex` / `codebuddy` / `dsh`) plus `git` are healthy. If an external panelist's CLI is missing, inform the user clearly before proceeding or falling back.
3. **Right-size the workflow**: Use the full multi-stage flow for medium/complex features (state machines, concurrency, billing/data consistency, multi-module or full-stack work). For trivial one-file tweaks, tell the user if a lightweight direct edit makes more sense.
4. If the target project is a Git repository with at least one commit, isolate workers with `create_worktree`. If it is not a Git repository, assign strictly disjoint file paths when more than one worker is involved.

---

## Stage 1: 异构联合参谋与 `SPEC.md` 契约落盘 (Joint Advisory & Contract Lock)

Filter `config.advisory.members` to enabled members and split them by `provider`:

- **Antigravity members (`provider == "antigravity"`)**: run in parallel via `run_workflow` (reference: [council_template.py](./scripts/council_template.py)), honoring each member's own `name`, `focus`, and `model` tier (`inherit` / `pro` / `flash` / `flash_lite`).
- **External CLI members (`provider in {"codex", "codebuddy", "dsh"}`)**: call `run_council_panelist` **in parallel in the same turn** with:
  - `stage: "advisory"`
  - `member_id: member.id` (server automatically loads `name`, `provider`, `model`, `focus` and enforces strictly read-only mode)
  - `workdir: repo_dir`
  - `prompt`: concise task summary + repo context + active default worker (`config.worker.default_worker`).

Synthesize ALL advisor outputs into a concise, fluff-free **`SPEC.md`** (written into the worktree / project working root so every worker and judge reads the exact same single source of truth):
- **Locked Interface Contracts**: exact API routes, request/response field names (casing locked verbatim, e.g. `remainingCredits`), data types, error codes, and state transitions.
- **Explicit File Ownership & UI Lock**:
  - For full-stack / UI tasks, prefer authoring frontend UI layout, visual components, and CSS on **Antigravity (Gemini)** first, while assigning core business logic, concurrency/state transitions, API handlers, and tests to the Stage 2 CLI worker(s).
  - Always list exact files the worker **owns** and exact files it **MUST NOT touch** (explicitly locking existing frontend/UI/CSS files whenever the worker is only tasked with backend/logic).
- **Concrete Verification Commands**: exact test, lint, and typecheck commands required before completion.

If critical product choices remain ambiguous, pause and clarify with `ask_question` before dispatching workers.

---

## Stage 2: 派活给力工干活与边界测试锁定 (Worker Execution & Edge-Case Tests)

1. **Create an isolated worktree** (for Git repos): `create_worktree(repo_dir, worker_name="<worker>-task")`. Place/copy the locked `SPEC.md` into the worktree so the worker reads it directly.
2. **Dispatch to the active worker tool** (leave `model`, `permission_mode`/`sandbox`, and `timeout_seconds` unset unless the user explicitly overrode them in chat, so the MCP server automatically applies the latest values from `council-config.json`):
   - `codebuddy` → `run_codebuddy_worker(workdir, task)`
   - `codex` → `run_codex_worker(workdir, task)` (tip: keep routine tasks on default/`low` reasoning effort; raise `reasoning_effort: "high"` only for hard core logic or deep edge-case hunting)
   - `dsh` → `run_dsh_worker(workdir, task)`
3. Pass a self-contained prompt containing:
   - Pointer to `SPEC.md` + key interface contracts.
   - Exact list of files it owns and files it must NOT touch — including an explicit **UI Lock** line whenever frontend files exist: *"Only implement logic and tests in your owned files; do NOT modify existing frontend components or CSS styles."*
   - **Test-Driven Edge-Case Requirement**: cover both happy paths and critical edge cases (e.g. duplicate rapid submissions/re-entrancy, downstream failure rollback, invalid/boundary inputs) with real executable tests, and run the verification commands before finishing.
4. Record the returned `session_id` so rework can resume the exact worker session (`--resume` for CodeBuddy, `codex exec resume` for Codex, `--session-id` for DSH).

When running multiple workers in parallel (only on explicit user request), create a separate worktree for each worker and never let two workers touch the same file.

---

## Stage 3: 异构三堂会审与测试驱动返工 (Multi-Model Tribunal & Fail-to-Pass Rework)

1. **Gather Ground-Truth Evidence**:
   - Call `inspect_worktree_diff(workdir)` for each worktree in use.
   - Do NOT rely solely on what the worker claimed in `final_answer`—always inspect the actual `git status`, `diffStat`, and `diff` (and verify no forbidden UI/out-of-scope files were modified).
2. **Convene the Tribunal in Parallel**:
   Filter `config.tribunal.members` to enabled judges and give every judge `SPEC.md` + each worker's diff + test output:
   - **Antigravity judges (`provider == "antigravity"`)**: run in parallel via `run_workflow` (reference: [council_template.py](./scripts/council_template.py)), each with its own `name`, `focus`, and `model` tier.
   - **External CLI judges (`provider in {"codex", "codebuddy", "dsh"}`)**: call `run_council_panelist` **in parallel in the same turn** with `stage: "tribunal"`, `member_id: judge.id`, `workdir: worktree_path`, and `prompt` containing `SPEC.md` + diff + test output. Read `parsed_verdict` (or `final_answer`) from the result.
   - **Anti-Overengineering & Evidence Guardrail (mandatory for every judge)**:
     - Report ONLY real, grounded defects (logic bugs, `SPEC.md` contract/field drift, concurrency/rollback holes, out-of-scope UI tampering, security or test gaps).
     - **Forbidden**: speculative abstractions, unnecessary enterprise patterns, or "nitpicking to look useful" (Systematic Overcorrection).
     - Every `blocker` or `major` logic defect MUST state a concrete reproducing input/scenario (not vague concern).
3. **Verdict & Fail-to-Pass Rework Loop**:
   - **All enabled judges `PASS`**: Integrate/merge the worktree branch(es) into the main repo, run final integration tests yourself, call `cleanup_worktree` for temporary worktrees (keep or remove temporary `SPEC.md` per project hygiene), and deliver a concise, readable summary & verification report to the user (noting which models participated in each stage).
   - **Any `REJECT`**: Compile actionable fix items across all judges and resume the same worker with its saved `session_id` using the **Test-Driven Defect Gate (Red → Minimal Fix → Green)**:
     1. First add/update a targeted unit test that reproduces the reported defect and fails (Red).
     2. Apply the minimal, scoped patch to fix the root cause without over-engineering or touching forbidden files.
     3. Re-run tests to confirm Red → Green and zero regressions.
     Then re-run the tribunal (cap automatic rework at `config.tribunal.max_rework_rounds`, default 2; escalate to the user if still failing).
