from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

from src.factory_pipeline import local_quality, self_heal


def test_optional_nextgen_tools_gracefully_skip_when_not_installed(tmp_path):
    (tmp_path / "demo.py").write_text("x = 1\n", encoding="utf-8")
    (tmp_path / "demo.ts").write_text("export const x = 1;\n", encoding="utf-8")

    res = local_quality.run_optional_nextgen_tools(
        tmp_path,
        ["demo.py", "demo.ts"],
        binary_finder=lambda *a, **k: "",
    )
    assert [(r.tool, r.status) for r in res] == [("ty", "skipped"), ("oxfmt", "skipped")]


def test_optional_nextgen_tools_run_when_present_and_surface_failures(tmp_path):
    (tmp_path / "a.py").write_text("x: int = 'bad'\n", encoding="utf-8")
    (tmp_path / "b.ts").write_text("export const b=1\n", encoding="utf-8")

    def fake_runner(args, cwd=None, env=None, timeout=None):
        if args[0].endswith("ty"):
            return subprocess.CompletedProcess(args, 1, "a.py:1: error type mismatch", "")
        if args[0].endswith("oxfmt"):
            return subprocess.CompletedProcess(args, 0, "ok", "")
        return subprocess.CompletedProcess(args, 0, "", "")

    rep = local_quality.run_local_quality_gate(
        tmp_path,
        changed_paths=["a.py", "b.ts"],
        runner=fake_runner,
        binary_finder=lambda tool, **k: f"/usr/local/bin/{tool}",
    )
    assert rep.ok is False
    by_tool = {t.tool: t.status for t in rep.optional_tools}
    assert by_tool == {"ty": "failed", "oxfmt": "passed"}
    assert "Optional Next-Gen Check Failed: `ty`" in rep.self_heal_feedback


def test_build_heal_prompt_includes_structured_audit_feedback():
    prompt = self_heal.build_heal_prompt(
        "Fix issue #42",
        heal_round=1,
        max_rounds=2,
        failure_output="pytest failed",
        changed_files=["src/a.py"],
        audit_feedback="### Pre-PR Auditor Findings\n- [error:broken-markdown-url] docs/a.md:1",
    )
    assert "pytest failed" in prompt
    assert "broken-markdown-url" in prompt


def test_run_factory_issue_feeds_pre_pr_auditor_failures_into_self_heal_round(tmp_path):
    path = Path(__file__).resolve().parents[2] / "scripts" / "dev" / "run_factory_issue.py"
    spec = importlib.util.spec_from_file_location("rfi_w5_mod", path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["rfi_w5_mod"] = mod
    spec.loader.exec_module(mod)

    agent_invocations: list[dict[str, str]] = []
    wt_holder: list[Path] = []

    def fake_runner(args, cwd=None, env=None, timeout=None):
        if args[:3] == ["git", "worktree", "add"]:
            wt = Path(args[4])
            wt.mkdir(parents=True, exist_ok=True)
            (wt / "docs").mkdir(exist_ok=True)
            # First pass leaves a broken markdown link for pre_pr_auditor to catch
            (wt / "docs" / "note.md").write_text("Bad [empty]()\n", encoding="utf-8")
            wt_holder.append(wt)
            return subprocess.CompletedProcess(args, 0, "", "")
        if len(args) >= 4 and args[0] == "git" and args[3] == "merge-base":
            return subprocess.CompletedProcess(args, 0, "abc123\n", "")
        if len(args) >= 4 and args[0] == "git" and args[3] == "diff":
            return subprocess.CompletedProcess(args, 0, "docs/note.md\n", "")
        if len(args) >= 4 and args[0] == "git" and args[3] == "ls-files":
            return subprocess.CompletedProcess(args, 0, "", "")
        if len(args) >= 2 and args[1].endswith("agent_runner.py"):
            agent_invocations.append(dict(env or {}))
            # On the Self-Heal retry (when AGENT_SELF_HEAL_FEEDBACK is passed), agent fixes the file!
            if (env or {}).get("AGENT_SELF_HEAL_FEEDBACK"):
                (wt_holder[0] / "docs" / "note.md").write_text("Fixed [Roxira](https://roxira.ir)\n", encoding="utf-8")
            payload = {
                "status": "pr-opened",
                "issue": 123,
                "executor": "opencode",
                "provider": "pool",
                "model": "pool/agent-strong-free",
                "self_heal_rounds": 0,
                "ci_passed": True,
                "cost_usd": 0.01,
                "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/9123",
            }
            return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
        return subprocess.CompletedProcess(args, 0, "", "")

    res = mod.launch_issue(
        issue_number=123,
        apply_mode=True,
        max_heal_rounds=2,
        repo_dir=tmp_path,
        worktrees_root=tmp_path / "wts",
        skip_hydrate=True,
        skip_py_hydrate=True,
        base_env={"PATH": "/usr/bin", "GITHUB_AGENT_TOKEN": "tok-test"},
        runner=fake_runner,
    )
    assert len(agent_invocations) == 2
    assert "broken-markdown-url" in agent_invocations[1]["AGENT_SELF_HEAL_FEEDBACK"]
    assert res["status"] == "pr-opened"
    assert res["self_heal_rounds"] == 1
    assert res["pre_pr_audit"]["ok"] is True
