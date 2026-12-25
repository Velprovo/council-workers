"""Exercise the hosted workflow template without starting any model."""
import importlib.util
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock


TEMPLATE = Path(__file__).resolve().parents[1] / "skills/council-workflow/scripts/council_template.py"
SPEC = importlib.util.spec_from_file_location("council_template", TEMPLATE)
workflow = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workflow)


class RosterTest(unittest.TestCase):
    def test_light_selects_one_enabled_member_before_splitting_providers(self):
        for stage in ("advisory", "tribunal"):
            hosted = {"name": "local", "provider": "antigravity"}
            members = [{"enabled": False}, {"provider": "codex"}, hosted]
            config = {stage: {"members": members}}
            self.assertEqual(workflow._antigravity_members(config, stage, "light"), [])
            self.assertEqual(workflow._antigravity_members(config, stage, "full"), [hosted])
            self.assertEqual(workflow._antigravity_members(config, stage, "skip"), [])
            members[1]["enabled"] = False
            self.assertEqual(workflow._antigravity_members(config, stage, "light"), [hosted])


class TribunalTest(unittest.IsolatedAsyncioTestCase):
    async def test_advisor_receives_resolved_worker_and_model(self):
        workflow.phase = Mock()
        workflow.log = Mock()
        workflow.agent = Mock(return_value="advice")

        async def run(members, callback):
            return [callback(member) for member in members]

        workflow.parallel = run
        plan = {"worker": "codex", "worker_args": {"model": "custom"},
                "advisory": {"members": [{"name": "reviewer", "model": "flash"}]}}
        await workflow.stage1_advisory("task", "repo", plan)
        kwargs = workflow.agent.call_args.kwargs
        self.assertIn("codex", kwargs["prompt"])
        self.assertIn("custom", kwargs["prompt"])
        self.assertEqual(kwargs["model"], "flash")

    async def evaluate(self, results):
        workflow.phase = Mock()
        workflow.log = Mock()
        workflow.parallel = AsyncMock(return_value=results)
        config = {"tribunal": {"members": [{"name": "judge"}]}}
        return await workflow.stage3_tribunal("spec", "diff", config)

    async def test_pass_and_minor_issue(self):
        issue = dict(worker="integration", severity="minor", location="a:1", description="typo", fix_suggestion="edit")
        results = [dict(verdict="PASS", summary="ok", issues=[issue])]
        self.assertEqual(await self.evaluate(results), results)

    async def test_incomplete_or_conflicting_results(self):
        issue = dict(worker="codex", severity="major", location="a:1", description="bug", fix_suggestion="fix")
        for results in ([], [{"verdict": "PASS", "summary": "ok"}],
                        [dict(verdict="PASS", summary="ok", issues=[issue])],
                        [dict(verdict="REJECT", summary="bad", issues=[])],
                        [dict(verdict="PASS", summary=" ", issues=[])]):
            with self.subTest(results=results), self.assertRaises(ValueError):
                await self.evaluate(results)
