# Council Workers (`异构参谋团 → 可配置力工 → 异构三堂会审`)

本插件为 Antigravity 提供跨模型多智能体协同开发工作流，并内置**原生可视化配置面板（MCP App）**：

1. **可视化配置面板（`open_council_config`）**：
   - 可从 Antigravity 左侧边栏、右侧边栏 `+` 菜单，或在对话中直接打开；
   - 支持**逐角色**切换执行引擎与模型：参谋团与三堂会审的每个角色均可独立选择 `Gemini (Antigravity)`、`ChatGPT / Codex CLI`、`CodeBuddy` 或 `DeepSeek DSH`，并支持编辑角色名称、职责描述和动态增删角色；
   - 支持切换阶段 2 默认力工（CodeBuddy / Codex CLI / DSH）、权限/沙箱策略、超时和最大返工轮次，并一键检测本机 CLI 就绪状态；
   - 配置持久化到 `council-config.json`（位于 `${PLUGIN_DATA}`），改完即生效，无需修改源码。
2. **阶段 1 · 异构联合参谋**：Gemini 参谋通过 `run_workflow` 并行执行，外部 CLI 参谋通过 `run_council_panelist` 以**只读模式**同步并发参与规划。
3. **阶段 2 · 隔离力工施工**：按配置的默认力工调度 `codebuddy`、`codex` 或 `dsh` 在独立 Git Worktree 中执行。
4. **阶段 3 · 异构三堂会审**：通过 `inspect_worktree_diff` 拉取真实 Diff，Gemini 评审官与外部 CLI 评审官（只读模式，支持提取结构化 `PASS`/`REJECT` 裁决）并行会审并闭环返工。

## 前置说明

- **CodeBuddy**：先在命令行完成 `codebuddy` 登录认证。
- **Codex CLI (ChatGPT)**：运行 `npm i -g @openai/codex` 安装后执行 `codex login`（或配置 `OPENAI_API_KEY`），即可在面板将参谋、力工或评审官切换为 ChatGPT / Codex CLI。
- **DSH**：配置 `DEEPSEEK_API_KEY` 或在面板勾选「启用桌面端已保存登录态」。
