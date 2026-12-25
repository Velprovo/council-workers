# Council Workers (`总控自适应路由 → 异构参谋团 → SPEC锁契约 → 可配置力工 → 异构三堂会审`)

本插件为 Antigravity 提供跨模型多智能体协同开发工作流，并内置**原生可视化配置面板（MCP App）**：

1. **可视化配置面板（`open_council_config`）**：
   - 可从 Antigravity 左侧边栏、右侧边栏 `+` 菜单，或在对话中直接打开；
   - **总控调度模式（v2.2 新增）**：支持在 **「手动固定」** 与 **「主控官自适应（Auto）」** 之间切换。开启自适应后，主控官先评估任务复杂度（`L1 简单` / `L2 中等` / `L3 困难`），按面板预设的 L1/L2/L3 分级路由表自动决定参谋规模、力工模型、Codex 推理强度（`low` / `medium` / `high`）、会审档位与返工轮次，并支持同一项目按子工单分别定级；
   - 支持**逐角色**切换执行引擎与模型：参谋团与三堂会审的每个角色均可独立选择 `Gemini (Antigravity)`、`ChatGPT / Codex CLI`、`CodeBuddy` 或 `DeepSeek DSH`，并支持编辑角色名称、职责描述和动态增删角色；
   - 支持切换阶段 2 默认力工（CodeBuddy / Codex CLI / DSH）、权限/沙箱策略、超时和最大返工轮次，并一键检测本机 CLI 就绪状态；
   - 配置持久化到 `council-config.json`（位于 `${PLUGIN_DATA}`），改完即生效，无需修改源码。
2. **阶段 1 · 异构联合参谋与 `SPEC.md` 契约落盘**：Gemini 参谋通过 `run_workflow` 并行执行，外部 CLI 参谋通过 `run_council_panelist` 以**只读模式**并发参与规划，收敛输出 `SPEC.md` 锁死接口契约与前端样式保护红线。
3. **阶段 2 · 隔离力工施工**：按手动或自适应路由结果调度 `codebuddy`、`codex` 或 `dsh` 在独立 Git Worktree 中执行，并用可执行单测锁定边界死角。
4. **阶段 3 · 异构三堂会审与红绿返工**：通过 `inspect_worktree_diff` 拉取真实 Diff，Gemini 与外部 CLI 评审官在「反过度设计护栏」下并行会审，驳回后按先红后绿单测闭环返工。

## 快速安装

直接克隆到 Antigravity 插件目录即可开箱即用（仓库已包含打包好的 `ui/dist/config.html`）：

```bash
git clone https://github.com/Velprovo/council-workers.git ~/.gemini/config/plugins/council-workers
```

## 前置说明

- **CodeBuddy**：先在命令行完成 `codebuddy` 登录认证。
- **Codex CLI (ChatGPT)**：运行 `npm i -g @openai/codex` 安装后执行 `codex login`（或配置 `OPENAI_API_KEY`），即可在面板将参谋、力工或评审官切换为 ChatGPT / Codex CLI。
- **DSH**：配置 `DEEPSEEK_API_KEY` 或在面板勾选「启用桌面端已保存登录态」。先用 `dsh --profile headless --help` 验证工作入口。模型留空时沿用 CLI 默认值。指定模型时，插件从本地 headless 配置读取服务商与推理设置，通过一次性的 `--patch` 覆盖模型，调用结束后清理。无法识别原配置时会停止派工，避免误换服务商。

## v2.6.0 确定性门禁、原子安全合入与运行看板

这一版吸收了主流多 Agent 编排系统的核心工程实践，在不堆叠多余角色的前提下加固流水线确定性与可观测性：

1. **确定性验证门禁（`verify_worktree_gate`）**：零 LLM 消耗，在拉起三堂会审前先校验改动/未追踪文件是否越过 `owned_files` 或触碰 `forbidden_files`（例如受保护的前端/CSS 目录），再按顺序执行真实构建/测试命令。门禁未通过直接打回原力工修复，避免无效评审开销。
2. **原子化安全合入（`integrate_worktree`）**：自动校验主仓库干净且 `HEAD` 未漂移，将工作树内全部已审改动（含未提交与新文件）临时快照后 squash 合入主仓库，执行合入后验证。验证或合并失败时自动回滚主仓库并完整保留工作树；提供 `commit_message` 且验证全绿时支持 `cleanup: true` 一并清理临时分支与目录。
3. **运行账本与「运行看板」标签页（`list_council_runs` / `prune_orphan_worktree`）**：在数据目录持久化轻量 `runs.json`（仅记录仓库名、分支、力工/模型、文件数、门禁状态与时间，不保存源码、提示词或密钥）。面板新增 **「运行看板」** 标签页，可一览最近工单与磁盘临时目录 `council-worktrees` 中的活跃/残留工作树，支持安全清理或强制清理（严格限定在临时目录根内）。
4. **可选仓库级策略 `.council.json`**：在项目根目录放置可选的 `.council.json` 即可声明该仓库的默认规则，`resolve_council_route`（传入 `repo_dir`）、`verify_worktree_gate` 与 `integrate_worktree` 会自动读取叠加：

```json
{
  "verify_commands": ["npm test", "npm run lint"],
  "owned_files": ["src/server/**", "tests/**"],
  "forbidden_files": ["src/ui/**", "**/*.css"],
  "min_tier": "L2",
  "protected_notes": "UI 由 Gemini 维护"
}
```

5. **适配器扩展预留**：`scripts/adapters/` 保持清晰的统一适配器接口，后续如需接入 Claude Code、OpenCode 等 CLI 只需新增适配器文件即可挂载（当前暂不接入未配置的 Claude Code）。

## v2.5.0 力工模型榜单与智能选型

在「总控调度模式」选择「主控官自适应」，展开后的「力工模型榜单」只影响阶段 2 的新工单。旧配置默认关闭选型，候选为空。已有的参谋、评审、权限、任务风险限制及返工上限保持原样。

1. 在「添加档位」选择启用的力工，填写账号实际可调用的 CLI 模型 ID。Codex 可区分默认、low、medium、high，其他 CLI 沿用自身推理配置。相同模型的不同力工和推理档位分别计分。最多登记 64 个档位。可填写擅长任务和个人点评，点评不会作为指令下发。
2. 任选一种初始数据来源。可直接手填初始分（0–100）和美元单任务成本，也可在 [Artificial Analysis](https://artificialanalysis.ai/data-api) 申请密钥，将 `AA_API_KEY`（也支持 `ARTIFICIAL_ANALYSIS_API_KEY`）设置为用户环境变量，重启宿主并点击「同步 AA 榜单」。在编辑器确认具体版本和档位，通过 slug 关联，手填数值优先。未评分的模型可以先按原配置使用并收集样本。候选列表不会因为同步自动扩张。
3. API 模式按美元成本排序。订阅模式按每个任务估计占用的配额百分比排序，需要分别手填消耗和剩余额度。余额不足、为零或未知时该档不参与推荐。数值不会自动扣减或探测订阅后台。两种口径均为估算，不改变 CLI 的登录或计费方式。
4. 选「只给建议」先观察。切换 L0–L3 可预览推荐与替代原因，切换预览不会改变派工等级。选「自动派工」后，才会将推荐写入实际 `worker_tool` 和 `worker_args`。每档指定模型优先，指定力工时只在该力工内比较，跟随默认力工时允许跨已启用的可用 CLI 选择。原力工只读时不自动改派，禁止为选型跨引擎切换到完全访问权限。CLI 启动检测无法证明某个具体模型已获授权。
5. 候选不足时保留原派工，`plan.selection` 会注明原因。候选停用、门槛与配额约束只作用于智能选型，原始配置仍可能指定被排除的档位。需要完全禁用某个力工时，请在力工配置中关闭它。执行失败后不会自动改派。

### 数据来源与计算口径

- [Artificial Analysis Data API](https://artificialanalysis.ai/data-api/docs/reference) 使用 `GET /api/v2/language/models/free` 分页获取智能指数和基准单任务美元成本。面板和派工只读本地快照，手动同步会消耗 API 请求额度。请求不包含项目资料。全部页面成功后才替换数据目录的 `aa-catalog.json`，失败保留旧快照。指数版本和同步日期在面板显示。AA 指数 / 美元只用同一条 AA 数据计算。
- 初始分和校准分使用 0–100 量表。各任务档独立统计。当有 n 个已验收结果时，内部表现分为 `100 × (一次通过数 + 0.6 × 返工通过数) / n`。校准分在初始分上加 `(内部表现分 − 75) × n / (n + 8)`，修正最多 ±15 分，总分限制在 0–100。没有样本时沿用初始分。默认最低分为 L0/L1 15、L2 30、L3 45，可在面板修改。这些权重与阈值是项目初始策略，尚未经过用户历史数据标定。
- 同档候选间，若另一档分数不低、成本不高、耗时不长，至少一项更优，标注替代建议。双方均无耗时时仅比较前两项，只有一方缺失时不判断倒挂。面板自动标出同档分数、成本和速度优势。
- 选型分为 `w × 校准分 + (1 − w) × (85 × 成本系数 + 15 × 速度系数)`。L0 到 L3 的 w 依次为 0.3、0.4、0.7、0.9。系数用合格候选最低成本或最短已知耗时除以自身值。零成本档的成本系数为 1，未知耗时没有速度加分。耗时用本地首次施工均值，缺少样本时取手填秒数。只推荐无更优替代的合格档位。
- 建议和自动模式下，执行已登记的档位且带有 `plan.worker_args.rating_tier` 时，成功的首次施工返回一次性 `rating_receipt`。主控按[工作流](skills/council-workflow/SKILL.md)在验收完成后调用 `record_model_outcome`，区分首次通过、返工后通过、最终未通过。CLI 成功退出本身不计分，恢复会话不另发凭据。手动固定模式不采集。面板「刷新本地记录」更新样本。
- 数据目录的 `model-outcomes.json` 保存最近 1000 个已记录结果和最多 200 个待验收凭据，包含随机标识、力工与模型档位、任务级别、耗时和结果，不存工单、源码、目录或会话 ID。恢复默认配置或移除候选不会清除历史和 AA 快照。

## v2.4.0 定级校准与 Gemini Decision 2

在「总控调度模式」中选择「主控官自适应」。L0 和外部对照是两个独立开关，初始都关闭。手动模式和未提供 `task_profile` 的旧版 L1–L3 调用保持原流程。

新工作流会在主控初判后向 `resolve_council_route` 提交以下结构化信息。字段枚举见 [任务特征定义](scripts/assessment.mjs)。

```json
{
  "tier": "L1",
  "task_profile": {
    "kind": "copy", "domain": "docs", "scope": "single_file",
    "contract": "none", "risk": "none", "evidence": "confirmed",
    "verification": "local"
  }
}
```

- 本地校准只依据已知事实。未知项提示复核，禁止进入 L0。涉及多文件、内部接口、集成测试或明确需要调查时至少 L2。跨模块、公共接口、硬件验证或明确高风险时至少 L3。权限、资金、数据丢失、固件、并发及其他明确高风险任务会安排全部已启用评审，子工单不能覆盖其 L3 施工档位。
- L0 只适用于已确认无风险、无接口变化且可本地验证的单文件文案、排版或独立 Hello World 示例。沿用 L1 力工、权限及工作树隔离，跳过参谋、独立 SPEC 和会审。主控必须检查完整差异并实际验证，发现越界或失败时停止快速流程。具体执行约束见 [工作流](skills/council-workflow/SKILL.md)。
- 外部对照按 [Gemini Decisions API](https://aistudio.google.com/docs/decisions-api) 调用。设置用户环境变量 `GEMINI_API_KEY` 后重启宿主，在面板开启对照。点击「测试示例」会发送一条固定模拟请求，可能消耗 API 额度，不计入统计。
- 开启后，每次具备完整特征且成功解析的非 L0 自动调度会发起一次请求。只向 Google 提交上述七个枚举值和固定问题，不附带主控初判、路径、工单原文、源码或凭据内容作为模型输入。未配置密钥、超时（5 秒）、限流或响应格式错误时保留本地方案，不自动重试。
- `assessment` 给出初判、本地建议、实际档位与风险。`decision` 给出对照建议、风险、执行方式、置信度、输入量和耗时。置信度低于 0.8、建议与本地结果不同或提示高风险时交由主控复核。外部结果无权直接改变派工。
- 数据目录的 `decision-history.json` 仅保存最近 50 次对照摘要。面板点击「刷新记录」查看最近一次结果和有效对照中的一致次数。与主控初判一致不等同于正确，后续仍需结合验收结果分析。

## v2.3.0 认证与连接

打开「Council 配置」，在顶部选择对应引擎的「登录与 API」。登录由 CLI 或官方网页完成。插件不提供密钥输入框，连接测试也不向 `council-config.json` 写入凭据或测试结果。

| 引擎 | 登录或设置密钥 |
|---|---|
| CodeBuddy | 在终端运行 `codebuddy`，输入 `/login`。使用 API 时按[官方认证说明](https://www.codebuddy.cn/docs/cli/iam)设置 `CODEBUDDY_API_KEY` 和对应地区。CLI 缺少可用的本机登录状态命令时，面板显示「登录待确认」。 |
| Codex CLI | 使用 `codex login` 登录。使用 API 时参阅 [Codex 认证说明](https://developers.openai.com/codex/auth/)。 |
| DeepSeek DSH | 从 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 获取密钥并设置 `DEEPSEEK_API_KEY`，或在桌面端登录后勾选「使用桌面端已保存登录态」。此开关与阶段 2 同步。 |

Windows 用户可在「编辑账户的环境变量」中设置密钥。更改后完全退出并重启 Antigravity，再检测环境。

- 「检测环境」只检查本机安装、登录状态和凭据线索。检测到凭据不代表模型可用。
- 「测试连接」使用卡片上显示的已保存力工模型，留空时使用 CLI 默认模型，不覆盖工单或角色模型。即使施工开关关闭，仍可手动测试该引擎。测试不会启用施工，也不会自动切换到其他引擎。
- 测试通过 `test_worker_connection` 在独立临时目录发起一次只读调用，固定提示要求模型仅回复 `COUNCIL_OK`，可能消耗额度。结果只返回状态、耗时和处理建议，原始输出不传给面板。模型或凭据选项发生变化后需要重新测试。

## v2.2.4 权限、恢复与长时间运行

- 新配置和恢复默认后的 CodeBuddy 使用 `acceptEdits`，可自动接受文件编辑。已保存的 `bypass` 会保留，重新启用 CodeBuddy 前请检查该选项。Codex 和 DSH 默认使用 `workspace-write`，外部评审继续使用只读参数。
- 服务端校验工具的必填参数、类型和权限选项。启用开关、登录态与强制清理参数使用布尔值 `true` 或 `false`。切换默认力工时会启用新选择，显式传入的 `enabled: false` 优先。
- 配置损坏或版本不受支持时，面板停止自动保存，服务端暂停派工。修复文件后点击「重新读取」。选择「恢复默认」时，先在同目录备份损坏的文件，再写入默认配置。备份失败时保留原文件。正常重置有效配置不会生成备份。
- MCP 单条输入上限为 16 MiB。CLI 标准输出和错误输出分别最多保留 8 MiB，标准输出截断时本次调用报告失败。已完成初始化的主机断开连接时，服务端会终止仍在运行的任务及子进程。已修改的工作树保留，重试前先复核差异。

## v2.2.3 调度与取消

- 新工单先调用 `resolve_council_route`。手动模式传 `{}`，自动模式传 `{"tier":"L1"}` 等。主控负责判断复杂度，服务端返回有序的参谋与评审名单、返工上限、施工工具 `worker_tool` 和调用参数 `worker_args`。精简模式在所有已启用角色中只取首位。
- 允许子工单定级时可传 `{"tier":"L2","work_order_tier":"L3"}`。只有施工参数按 L3 调整，参谋、会审与返工上限沿用项目的 L2。
- 自动模式按指定力工、默认力工、CodeBuddy、Codex、DSH 的顺序去重选择，跳过禁用或检测失败的引擎。降级原因见 `fallback_reason`，替代力工使用自身配置的模型。手动模式和直接调用具体力工时不会换引擎。没有可用力工或已安排的评审缺席时调度报错。
- 三个施工工具分别检查力工开关。只读参谋和评审使用自己的角色开关，允许只参与评审的 CLI 关闭施工权限。
- 环境检测验证本地 CLI 工作入口并显示可用的登录提示，不发送模型请求。显示「可启动」仍需具备实际模型访问权限。
- 根据 MCP 结果的 `isError` 判断调用是否成功。CodeBuddy 未登录和 Codex 写入失败时，CLI 都可能返回退出码 0。遇到空回复、认证错误或未修复的补丁失败时，请先检查 `errors` 和工作树差异。
- 取消通知按 `requestId` 停止对应进程树。取消或超时不会回滚已写入的文件，请在重试前检查原工作树。

## v2.2.2 配置保存

- 面板在停止编辑 400 毫秒后自动保存。同一面板一次只发出一个写入请求，连续修改会合并到下一次保存。保存失败后可以点击「立即保存」重试。
- `save_council_config` 支持局部更新。例如传入 `{"config":{"tribunal":{"max_rework_rounds":0}}}` 只修改返工轮次，保留角色、模型和路由。字段可以显式设为 `false`、`0` 或允许的空字符串。
- `advisory.members` 和 `tribunal.members` 各自按完整有序列表替换，每组 1–8 人。通过工具编辑单个角色时，先读取最新列表，修改后传回整组。恢复全部默认值请使用 `reset_council_config`。

## v2.2.1 会审与返工

- `create_worktree` 会记录创建时的提交。后续 `inspect_worktree_diff` 比较该提交与当前工作区，包含已提交、暂存、未暂存及未忽略的新文件。已有工作树可显式传入 `base_commit`。普通仓库默认比较 `HEAD`，审查整条分支时需指定起点。
- 补丁默认最多返回 24,000 个字符。遇到 `diffTruncated: true`，请提高 `max_diff_chars` 或分文件补审。取证失败、评审缺失或结论矛盾时暂停验收。
- `cleanup_worktree` 默认保留有未提交改动的工作树。指定 `branch_name` 时，分支须与工作树匹配且已合并到主检出目录的 `HEAD`。只有明确放弃成果时才使用 `force: true`，它会丢弃本地修改并强制删除指定的未合并分支。

## 开发与维护

MCP 启动入口仍为 `scripts/worker-mcp-server.mjs`。安装或复制插件时请保留完整的 `scripts/` 目录。服务端只依赖 Node.js 内置模块。

| 修改内容 | 对应文件（相对于 `scripts/`） |
|---|---|
| JSON-RPC 分帧、连接关闭、请求取消、面板资源读取 | `stdio.mjs`、`worker-mcp-server.mjs` |
| MCP 工具参数与调用分发 | `tool-definitions.mjs`、`tool-handlers.mjs` |
| 默认值、旧版迁移、局部更新与持久化 | `config.mjs` |
| 任务特征、定级校准、Gemini 对照记录 | `assessment.mjs`、`decisions.mjs` |
| 模型评分、成本比较、AA 快照与验收历史 | `ranking.mjs`、`model-data.mjs` |
| 本地检测、手动连接测试、选人和力工降级 | `health.mjs`、`connection.mjs`、`routing.mjs` |
| CLI 命令生成、启动探测参数和响应解析 | `adapters/codebuddy.mjs`、`adapters/codex.mjs`、`adapters/dsh.mjs` |
| 施工与只读评审的调用流程、结论校验 | `workers.mjs` |
| 进程启动、输出、超时与进程树终止 | `subprocess.mjs` |
| 工作树创建、差异检查和清理 | `worktrees.mjs` |
| 确定性验证门禁与原子化安全合入 | `gate.mjs` |
| 外部运行账本与残留工作树管理 | `runs.mjs` |
| 仓库级 `.council.json` 策略加载 | `project-policy.mjs` |

修改 CLI 参数时，分别检查 `workerCommand` 和 `panelistCommand`。评审命令单独构造，避免沿用施工权限或恢复施工会话。修改 CLI 输出解析时，使用脱敏的示例输出在 `tests/adapters.test.mjs` 中补充测试。

### 本地回归测试

在仓库根目录运行以下命令。测试使用临时 Git 仓库、模拟 CLI 和模拟面板宿主，不需要模型账号。

```sh
node --test tests/adapters.test.mjs tests/bridge.test.mjs tests/decisions.test.mjs tests/ranking.test.mjs tests/panel.test.mjs tests/gate-runs.test.mjs
python -m unittest discover -s tests
```

Windows 上可用 `py` 替代 `python`。
