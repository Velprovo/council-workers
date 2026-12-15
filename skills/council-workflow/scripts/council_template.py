"""
Reference `run_workflow` script template for Antigravity-hosted members of
Stage 1 (Joint Advisory) and Stage 3 (Tribunal Review).

Supports both manual config and adaptive L1/L2/L3 routing overrides
(`tier_override` and `panel_mode` = "skip" | "light" | "full").
External CLI members (provider in {"codex", "codebuddy", "dsh"}) are dispatched
in parallel in the same turn via the `run_council_panelist` MCP tool.
"""


def _agent_model_kwargs(tier: str | None) -> dict:
    if tier and tier != "inherit":
        return {"model": tier}
    return {}


def _antigravity_members(config: dict | None, stage: str, panel_mode: str = "full") -> list[dict]:
    if panel_mode == "skip":
        return []
    members = (config or {}).get(stage, {}).get("members", [])
    enabled = [
        m
        for m in members
        if m.get("enabled", True) and m.get("provider", "antigravity") == "antigravity"
    ]
    if panel_mode == "light":
        return enabled[:1]
    return enabled


# Example Stage 1: Antigravity-hosted Advisors (external CLI advisors run via run_council_panelist)
async def stage1_advisory(
    task_summary: str,
    repo_context: str,
    config: dict | None = None,
    tier_override: str | None = None,
    panel_mode: str = "full",
):
    phase("Stage 1: 联合参谋规划 (Antigravity 成员)")

    cfg = config or {}
    worker_cfg = cfg.get("worker", {})
    default_worker = worker_cfg.get("default_worker", "codebuddy")
    worker_model = worker_cfg.get(default_worker, {}).get("model") or "CLI 默认模型"

    advisors = _antigravity_members(cfg, "advisory", panel_mode=panel_mode)
    if not advisors:
        log("No Antigravity advisors scheduled (skipped or delegated to external CLIs).")
        return []

    results = await parallel(
        advisors,
        lambda adv: agent(
            prompt=(
                f"你是【{adv['name']}】。\n"
                f"职责：{adv.get('focus', '')}\n"
                f"当前默认力工：{default_worker}（模型：{worker_model}）。\n\n"
                f"需求描述：\n{task_summary}\n\n"
                f"仓库背景：\n{repo_context}\n\n"
                "请输出精炼、可执行的设计建议（不要废话）。"
            ),
            schema={"type": "string"},
            role=adv["name"],
            **_agent_model_kwargs(tier_override or adv.get("model")),
        ),
    )

    for adv, out in zip(advisors, results):
        used_tier = tier_override or adv.get("model", "inherit")
        log(f"=== {adv['name']} [antigravity:{used_tier}] ===\n{out}")
    return results


# Example Stage 3: Antigravity-hosted Judges (external CLI judges run via run_council_panelist)
async def stage3_tribunal(
    spec: str,
    diffs_and_logs: str,
    config: dict | None = None,
    tier_override: str | None = None,
    panel_mode: str = "full",
):
    phase("Stage 3: 三堂会审 (Antigravity 评审官)")

    judges = _antigravity_members(config, "tribunal", panel_mode=panel_mode)
    if not judges:
        log("No Antigravity judges scheduled (delegated to external CLIs).")
        return []

    verdict_schema = {
        "type": "object",
        "properties": {
            "verdict": {"type": "string", "enum": ["PASS", "REJECT"]},
            "summary": {"type": "string"},
            "issues": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "worker": {"type": "string", "enum": ["codebuddy", "codex", "dsh", "integration"]},
                        "severity": {"type": "string", "enum": ["blocker", "major", "minor"]},
                        "location": {"type": "string"},
                        "description": {"type": "string"},
                        "fix_suggestion": {"type": "string"},
                    },
                    "required": ["worker", "severity", "description", "fix_suggestion"],
                },
            },
        },
        "required": ["verdict", "summary", "issues"],
    }

    verdicts = await parallel(
        judges,
        lambda j: agent(
            prompt=(
                f"你是【{j['name']}】，请严格独立审查，不要放水，也不要没病找病。\n"
                f"审查标准：{j.get('focus', '')}\n"
                "反过度设计护栏：\n"
                "1. 只报告真实、有代码依据的缺陷（逻辑 Bug、SPEC.md 字段/契约偏差、并发/回滚死角、越界改前端样式、安全或测试缺失）；严禁为了显得有用而提倡无根据的抽象重构或过度设计。\n"
                "2. 每条 blocker 或 major 级逻辑缺陷必须写明具体的复现输入/触发场景，便于力工先写失败单测再做最小修复。\n\n"
                f"原始联合参谋 SPEC：\n{spec}\n\n"
                f"力工实际改动 Diff 与执行输出：\n{diffs_and_logs}\n\n"
                "若存在 blocker 或影响正确性的 major 问题，verdict 必须为 REJECT。"
            ),
            schema=verdict_schema,
            role=j["name"],
            **_agent_model_kwargs(tier_override or j.get("model")),
        ),
    )

    for j, v in zip(judges, verdicts):
        used_tier = tier_override or j.get("model", "inherit")
        log(f"=== {j['name']} [antigravity:{used_tier}]: {v['verdict']} ===\n{v['summary']}")
    return verdicts
