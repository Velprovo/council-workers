import {
  CODEBUDDY_PERMS, CODEX_REASONING, CODEX_SANDBOXES, DSH_PERMS, EXTERNAL_PANEL_PROVIDERS,
} from "./config.mjs";
import { profileSchema } from "./assessment.mjs";
import { TIERS } from "./routing.mjs";

export const SERVER_INFO = {
  name: "council-workers-bridge",
  version: "2.6.0",
};

export const APP_URI = "ui://council-workers/config.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

export const APP_RESOURCE = {
  uri: APP_URI,
  name: "Council Workers 配置面板",
  description: "可视化配置 Council Workers 各阶段角色引擎、模型、默认力工与运行参数",
  mimeType: APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
};

const ratingTier = { type: "string", enum: ["L0", ...TIERS],
  description: "Copy rating_tier from plan.worker_args when present. A successful first execution may issue a single-use rating_receipt." };

export const TOOLS = [
  {
    name: "open_council_config",
    title: "Council 配置面板",
    description:
      "Open the interactive Council Workers configuration UI panel (side pane or full page) where the user can visually configure per-role engines/models for Stage 1 advisors, Stage 2 workers (CodeBuddy, Codex, DSH), and Stage 3 tribunal judges.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Council 配置", hideFloatingComposer: true },
          { type: "global", title: "Council 配置" },
        ],
      },
    },
  },
  {
    name: "get_council_config",
    title: "读取 Council 配置",
    description:
      "Read the active persisted Council Workers configuration (per-member Stage 1 advisory roster, Stage 2 workers, and per-member Stage 3 tribunal roster). Always call this before starting a council-workflow run.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "save_council_config",
    title: "保存 Council 配置",
    description: "Validate and persist council-config.json (used by both the configuration UI and orchestrator when the user asks to update saved defaults).",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "object",
          description: "Full or partial settings. Nested fields are merged. Each supplied members array replaces the entire ordered roster (1–8 roles). Use reset_council_config to restore defaults.",
        },
      },
      required: ["config"],
      additionalProperties: false,
    },
  },
  {
    name: "reset_council_config",
    title: "恢复默认配置",
    description: "Reset council-config.json to default settings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "check_workers_health",
    description:
      "Check whether CodeBuddy (codebuddy), OpenAI Codex CLI (codex), DeepSeek DSH (dsh), and Git are installed and runnable on this machine, plus credential hints (without leaking secrets).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "test_worker_connection",
    title: "测试模型连接",
    description: "Only on explicit user request. Sends one short read-only test using the saved worker model. May consume quota. Never supply credentials.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: EXTERNAL_PANEL_PROVIDERS },
        confirm: { type: "boolean", enum: [true] },
        expected_model: { type: "string", description: "Saved model ID, or an empty string for CLI default." },
        expected_stored_auth: { type: "boolean", description: "Expected DSH stored login toggle." },
      },
      required: ["provider", "confirm", "expected_model"],
      additionalProperties: false,
    },
  },
  {
    name: "test_decision_connection",
    title: "测试 Gemini Decision 2",
    description: "Run one fixed synthetic comparison only on explicit request. May consume Gemini API quota.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", enum: [true] } },
      required: ["confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "get_model_data",
    description: "Read local Artificial Analysis catalog and aggregated acceptance outcomes. No network.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sync_model_catalog",
    description: "Fetch the Artificial Analysis free catalog on explicit request, consuming API quota.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: { type: "object", properties: { confirm: { type: "boolean", enum: [true] } },
      required: ["confirm"], additionalProperties: false },
  },
  {
    name: "record_model_outcome",
    description: "Record one final verified acceptance outcome per original worker rating_receipt. passed = accepted on first attempt, reworked = accepted after fixes, failed = rejected after review. Never infer acceptance from CLI exit or rate infrastructure failures.",
    inputSchema: { type: "object", properties: {
      receipt: { type: "string" }, result: { type: "string", enum: ["passed", "reworked", "failed"] },
    }, required: ["receipt", "result"], additionalProperties: false },
  },
  {
    name: "resolve_council_route",
    title: "解析 Council 调度方案",
    description: "Check CLI startup and resolve the exact advisor and judge rosters, rework limit, worker_tool and worker_args for a new job. Auto mode requires tier. Supply task_profile for local calibration. Only if explicitly enabled, a non-L0 auto route also sends these fixed categories to Gemini Decision 2 for comparison.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["L0", ...TIERS], description: "Overall project complexity in auto mode. L0 requires opt-in and a verified trivial task_profile." },
        task_profile: profileSchema,
        work_order_tier: { type: "string", enum: TIERS, description: "Optional Stage 2 override for this work order only." },
        repo_dir: { type: "string", description: "Optional repository root path to load .council.json project policy (min_tier, verify_commands, forbidden_files)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "run_council_panelist",
    description:
      "Run an external CLI model (Codex / ChatGPT, CodeBuddy, or DeepSeek DSH) in STRICTLY READ-ONLY mode as a Stage 1 advisor or Stage 3 tribunal judge. Use this whenever a member in advisory.members or tribunal.members has provider 'codex', 'codebuddy', or 'dsh'.",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: ["advisory", "tribunal"],
          description: "Which council stage this panelist is participating in ('advisory' or 'tribunal').",
        },
        member_id: {
          type: "string",
          description: "Optional member ID from council-config.json (e.g. 'architect', 'quality') to automatically load its name, provider, model, and focus.",
        },
        provider: {
          type: "string",
          enum: EXTERNAL_PANEL_PROVIDERS,
          description: "Optional provider override ('codex', 'codebuddy', or 'dsh'). Defaults to the member's configured provider.",
        },
        model: {
          type: "string",
          description: "Optional model ID override. If omitted, uses the member's model or falls back to that CLI's configured model.",
        },
        reasoning_effort: {
          type: "string",
          enum: CODEX_REASONING,
          description: "Optional reasoning effort override for Codex panelists ('low', 'medium', 'high', 'xhigh', 'max', 'ultra'). Defaults to worker.codex.reasoning_effort.",
        },
        workdir: {
          type: "string",
          description: "Absolute path to the repository or worktree for read-only codebase inspection.",
        },
        prompt: {
          type: "string",
          description: "Context and instructions for the advisor or judge (for tribunal, include the Stage 1 Spec, git diff, and test output).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description: "Execution timeout in seconds (defaults to 300, max 1800).",
        },
      },
      required: ["stage", "workdir", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "create_worktree",
    description:
      "Create an isolated Git worktree and branch in the OS temp folder so workers can edit code concurrently without touching the main working tree or colliding with each other.",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: {
          type: "string",
          description: "Absolute path to the main Git repository root.",
        },
        worker_name: {
          type: "string",
          description: "Short identifier for the worker slice, e.g. 'codebuddy-task', 'codex-task', or 'dsh-backend'.",
        },
        base_ref: {
          type: "string",
          description: "Git ref to branch from (defaults to 'HEAD').",
        },
      },
      required: ["repo_dir", "worker_name"],
      additionalProperties: false,
    },
  },
  {
    name: "run_codebuddy_worker",
    description:
      "Dispatch a concrete coding/testing task to Tencent CodeBuddy Code CLI (codebuddy -p --output-format json) in a target directory or worktree. Uses model/permission/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where CodeBuddy should execute.",
        },
        rating_tier: ratingTier, task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional CodeBuddy model ID override. If omitted, reads worker.codebuddy.model from council-config.json.",
        },
        permission_mode: {
          type: "string",
          enum: CODEBUDDY_PERMS,
          description: "'bypass' explicitly passes -y for autonomous edits/commands; 'acceptEdits' (new default) auto-accepts edits; 'plan' is read-only. Defaults to council-config.json.",
        },
        session_id: {
          type: "string",
          description: "Optional CodeBuddy session ID to resume (--resume) for rework.",
        },
        continue_latest: {
          type: "boolean",
          description: "Pass -c to continue the most recent CodeBuddy session in workdir.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra directories CodeBuddy tools may access (--add-dir).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "run_codex_worker",
    description:
      "Dispatch a concrete coding/testing task to OpenAI Codex CLI (codex exec --json) in a target directory or worktree. Uses model/sandbox/reasoning_effort/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where Codex should execute.",
        },
        rating_tier: ratingTier, task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional Codex model ID override (e.g. 'gpt-5.3-codex', 'o3'). If omitted, uses council-config.json (or Codex CLI default if empty).",
        },
        sandbox: {
          type: "string",
          enum: CODEX_SANDBOXES,
          description: "Codex sandbox policy ('workspace-write', 'read-only', 'danger-full-access'). Defaults to council-config.json.",
        },
        reasoning_effort: {
          type: "string",
          enum: CODEX_REASONING,
          description: "Optional reasoning effort override ('low', 'medium', 'high', 'xhigh', 'max', 'ultra'). Defaults to council-config.json.",
        },
        session_id: {
          type: "string",
          description: "Optional Codex thread_id to resume (codex exec resume <session_id>) for rework.",
        },
        continue_latest: {
          type: "boolean",
          description: "Use codex exec resume --last to continue the latest Codex session in workdir.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra writable directories (--add-dir).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "run_dsh_worker",
    description:
      "Dispatch a concrete coding/testing task to DeepSeek Harness (dsh --profile headless --json) in a target directory or worktree. Uses model/permission/use_stored_auth/timeout from council-config.json unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the directory or git worktree where DSH should execute.",
        },
        rating_tier: ratingTier, task: {
          type: "string",
          description: "Complete task specification: goal, files owned, constraints, and verification commands to run.",
        },
        model: {
          type: "string",
          description: "Optional DSH model override. If omitted, reads worker.dsh.model from council-config.json (or DSH CLI default if empty).",
        },
        permission_mode: {
          type: "string",
          enum: DSH_PERMS,
          description: "DSH sandbox permission mode (defaults to council-config.json).",
        },
        session_id: {
          type: "string",
          description: "Optional existing DSH session ID to resume when sending rework feedback.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra absolute writable directories.",
        },
        use_stored_auth: {
          type: "boolean",
          description: "Set true to load DSH GUI stored credentials instead of only DEEPSEEK_API_KEY env/.env (defaults to council-config.json).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description: "Execution timeout in seconds (defaults to council-config.json, max 1800).",
        },
      },
      required: ["workdir", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "inspect_worktree_diff",
    description:
      "Inspect git status, diff --stat, untracked files, and bounded full git diff for a worker directory/worktree so tribunal reviewers can audit changes.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Absolute path of the worker directory or git worktree.",
        },
        base_commit: {
          type: "string",
          description: "Optional comparison commit. Defaults to the recorded create_worktree base, or HEAD for ordinary repositories.",
        },
        max_diff_chars: {
          type: "number",
          minimum: 1,
          description: "Maximum characters of unified diff to return (defaults to 24000).",
        },
      },
      required: ["workdir"],
      additionalProperties: false,
    },
  },
  {
    name: "cleanup_worktree",
    description:
      "Remove a temporary Git worktree created by create_worktree after its changes have been merged or discarded.",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: {
          type: "string",
          description: "Absolute path to the main Git repository root.",
        },
        worktree_path: {
          type: "string",
          description: "Absolute path of the worktree to remove.",
        },
        branch_name: {
          type: "string",
          description: "Optional council/ branch to delete. Must match the worktree's current branch.",
        },
        force: {
          type: "boolean",
          description: "Explicitly discard local edits and, if branch_name is supplied, unmerged commits. Defaults to false.",
        },
      },
      required: ["repo_dir", "worktree_path"],
      additionalProperties: false,
    },
  },
  {
    name: "verify_worktree_gate",
    title: "验证工作树门禁",
    description:
      "Deterministic zero-LLM verification gate. Checks changed/untracked files against owned_files and forbidden_files (merged with optional .council.json policy), then executes verification commands. Run this BEFORE convening the tribunal.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Absolute path of the worker directory or git worktree." },
        base_commit: { type: "string", description: "Optional baseline commit. Defaults to recorded create_worktree base or HEAD." },
        owned_files: { type: "array", items: { type: "string" }, description: "Optional glob patterns the worker is allowed to modify." },
        forbidden_files: { type: "array", items: { type: "string" }, description: "Optional glob patterns the worker must NOT modify (merged with .council.json)." },
        commands: { type: "array", items: { type: "string" }, description: "Optional shell verification commands (defaults to .council.json verify_commands)." },
        allow_spec_md: { type: "boolean", description: "Allow SPEC.md in the diff without triggering boundary violations (defaults to true)." },
        timeout_seconds: { type: "number", minimum: 5, maximum: 900, description: "Per-command timeout in seconds (defaults to 180)." },
      },
      required: ["workdir"],
      additionalProperties: false,
    },
  },
  {
    name: "integrate_worktree",
    title: "安全合入工作树",
    description:
      "Atomically integrate a reviewed council/ worktree (including uncommitted/new files) into the clean main repo via squash merge, run post-integration verification, roll back cleanly on failure while preserving the worktree, and optionally clean up.",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: { type: "string", description: "Absolute path to the main Git repository root." },
        worktree_path: { type: "string", description: "Absolute path of the reviewed council/ worktree." },
        base_commit: { type: "string", description: "Optional expected baseline commit for drift check." },
        commit_message: { type: "string", description: "Optional commit message. Required if cleanup=true." },
        verify_commands: { type: "array", items: { type: "string" }, description: "Optional post-integration verification commands (defaults to .council.json verify_commands)." },
        skip_verify: { type: "boolean", description: "Skip .council.json verification commands (defaults to false)." },
        rollback_on_failure: { type: "boolean", description: "Reset repo_dir back to pre-merge HEAD if post-integration verification fails (defaults to true)." },
        allow_moved_head: { type: "boolean", description: "Allow integration even if repo_dir HEAD moved since base_commit (defaults to false)." },
        cleanup: { type: "boolean", description: "Remove worktree and council/ branch after successful commit and verification (defaults to false)." },
        timeout_seconds: { type: "number", minimum: 5, maximum: 900, description: "Per-command verification timeout in seconds (defaults to 180)." },
      },
      required: ["repo_dir", "worktree_path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_council_runs",
    title: "查看运行账本",
    description:
      "List recent tracked Council worktree runs (from runs.json) and any active or orphaned directories currently on disk inside the council-worktrees temp root.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "prune_orphan_worktree",
    title: "清理残留工作树",
    description:
      "Safely remove a worktree directory inside the OS temp council-worktrees root and mark its run entry as cleaned. Refuses paths outside council-worktrees.",
    inputSchema: {
      type: "object",
      properties: {
        worktree_path: { type: "string", description: "Absolute path inside council-worktrees." },
        confirm: { type: "boolean", enum: [true], description: "Explicit confirmation to clean this worktree." },
        repo_dir: { type: "string", description: "Optional parent Git repo path." },
        force: { type: "boolean", description: "Discard unmerged/dirty contents or remove a detached folder. Defaults to false." },
      },
      required: ["worktree_path", "confirm"],
      additionalProperties: false,
    },
  },
];
