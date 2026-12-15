"""Unit tests for scripts/dev/run_factory_issue.py (L3-B)."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

launcher = None


@pytest.fixture(scope="session", autouse=True)
def _load_launcher():
    global launcher
    if launcher is None:
        path = Path(__file__).resolve().parents[2] / "scripts" / "dev" / "run_factory_issue.py"
        spec = importlib.util.spec_from_file_location("run_factory_issue_mod", path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["run_factory_issue_mod"] = mod
        spec.loader.exec_module(mod)
        launcher = mod
    return launcher


def test_default_mode_is_strict_dry_run_and_cleans_up_worktree(tmp_path):
    calls: list[tuple[list[str], dict | None]] = []
    wt_created: list[Path] = []

    def fake_runner(args, cwd=None, env=None, timeout=None):
        calls.append((list(args), dict(env) if env else None))
        if args[:3] == ["git", "worktree", "add"]:
            wt = Path(args[4])
            wt.mkdir(parents=True, exist_ok=True)
            wt_created.append(wt)
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[:3] == ["git", "worktree", "remove"]:
            wt = Path(args[4])
            if wt.exists():
                wt.rmdir()
            return subprocess.CompletedProcess(args, 0, "", "")
        if len(args) >= 2 and args[1].endswith("agent_runner.py"):
            payload = {
                "status": "dry-run",
                "issue": 88,
                "branch": "agent/88-test",
                "executor": "opencode",
                "provider": "pool",
                "model": "pool/agent-strong-free",
                "key_slot": "KEYPOOL_MASTER_KEY",
            }
            return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
        return subprocess.CompletedProcess(args, 0, "", "")

    res = launcher.launch_issue(
        issue_number=88,
        executor="opencode",
        apply_mode=False,
        repo_dir=tmp_path,
        worktrees_root=tmp_path / "wts",
        ledger_path=tmp_path / "ledger.jsonl",
        base_env={"PATH": "/usr/bin"},
        runner=fake_runner,
    )
    assert res["status"] == "dry-run"
    assert res["mode"] == "dry-run"
    assert res["provider"] == "pool"
    assert res["key_slot"] == "KEYPOOL_MASTER_KEY"
    # Verify agent_runner was called with --dry-run and NOT AGENT_RUNTIME=ci-box
    agent_calls = [(a, e) for a, e in calls if len(a) >= 2 and a[1].endswith("agent_runner.py")]
    assert len(agent_calls) == 1
    assert "--dry-run" in agent_calls[0][0]
    assert agent_calls[0][1]["AGENT_ENABLED"] == "0"
    assert "AGENT_RUNTIME" not in agent_calls[0][1]
    # Verify cleanup ran unconditionally
    assert any(a[:3] == ["git", "worktree", "remove"] for a, _ in calls)
    assert wt_created and not wt_created[0].exists()


def test_apply_mode_hydrates_deps_enforces_ci_box_and_redacts_secrets(tmp_path):
    calls: list[tuple[list[str], dict | None]] = []
    secret_tok = "sk-" + ("z" * 22)

    def fake_runner(args, cwd=None, env=None, timeout=None):
        calls.append((list(args), dict(env) if env else None))
        if args[:3] == ["git", "worktree", "add"]:
            wt = Path(args[4])
            (wt / "scripts" / "dev").mkdir(parents=True, exist_ok=True)
            (wt / "scripts" / "dev" / "hydrate_worktree_deps.sh").write_text("#!/bin/sh\nexit 0\n")
            (wt / "output_apps" / "enterprise_hub").mkdir(parents=True, exist_ok=True)
            (wt / "output_apps" / "enterprise_hub" / "package-lock.json").write_text("{}")
            return subprocess.CompletedProcess(args, 0, "", "")
        if len(args) >= 2 and args[1].endswith("agent_runner.py"):
            payload = {
                "status": "pr-opened",
                "issue": 99,
                "branch": "agent/99-demo",
                "executor": "claude",
                "provider": "openrouter",
                "model": "openrouter/test-model",
                "key_slot": "OPENROUTER_API_KEY_AGENTS",
                "self_heal_rounds": 1,
                "ci_passed": True,
                "cost_usd": 0.0042,
                "cost_breakdown": [{"attempt": 1, "cost_usd": 0.0042}],
                "tokens_in": 900,
                "tokens_out": 200,
                "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/9999",
                "detail": f"leaked {secret_tok}",
            }
            return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
        return subprocess.CompletedProcess(args, 0, "", "")

    res = launcher.launch_issue(
        issue_number=99,
        executor="claude",
        apply_mode=True,
        repo_dir=tmp_path,
        worktrees_root=tmp_path / "wts",
        ledger_path=tmp_path / "ledger.jsonl",
        base_env={"PATH": "/usr/bin", "GITHUB_AGENT_TOKEN": "tttt", "OPENROUTER_API_KEY": secret_tok},
        runner=fake_runner,
    )
    assert res["status"] == "pr-opened"
    assert res["mode"] == "apply"
    assert res["executor"] == "claude"
    assert res["self_heal_rounds"] == 1
    assert res["ci_passed"] is True
    assert res["cost_usd"] == 0.0042
    assert res["pr_url"].endswith("/pull/9999")
    assert res["hydrate"]["hydrated"] is True
    assert secret_tok not in json.dumps(res)
    assert "[REDACTED]" in res["detail"]

    agent_calls = [(a, e) for a, e in calls if len(a) >= 2 and a[1].endswith("agent_runner.py")]
    assert "--dry-run" not in agent_calls[0][0]
    assert agent_calls[0][1]["AGENT_RUNTIME"] == "ci-box"
    assert agent_calls[0][1]["AGENT_USE_WORKTREE"] == "1"
    assert agent_calls[0][1]["AGENT_ENABLED"] == "1"
    assert any(a[0] == "bash" and a[1].endswith("hydrate_worktree_deps.sh") for a, _ in calls)
    assert any(a[:3] == ["git", "worktree", "remove"] for a, _ in calls)


def test_apply_mode_fails_closed_without_github_token(tmp_path):
    res = launcher.launch_issue(
        issue_number=55,
        apply_mode=True,
        repo_dir=tmp_path,
        base_env={"PATH": "/nonexistent"},
        runner=lambda *a, **k: subprocess.CompletedProcess([], 1, "", ""),
    )
    assert res["status"] == "error"
    assert "GITHUB_AGENT_TOKEN" in res["error"]


def test_cleanup_runs_even_when_runner_raises(tmp_path):
    removed: list[str] = []

    def failing_runner(args, cwd=None, env=None, timeout=None):
        if args[:3] == ["git", "worktree", "add"]:
            Path(args[4]).mkdir(parents=True, exist_ok=True)
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[:3] == ["git", "worktree", "remove"]:
            removed.append(args[4])
            return subprocess.CompletedProcess(args, 0, "", "")
        if len(args) >= 2 and args[1].endswith("agent_runner.py"):
            raise RuntimeError("boom")
        return subprocess.CompletedProcess(args, 0, "", "")

    with pytest.raises(RuntimeError, match="boom"):
        launcher.launch_issue(
            issue_number=77,
            apply_mode=False,
            repo_dir=tmp_path,
            worktrees_root=tmp_path / "wts",
            base_env={"PATH": "/usr/bin"},
            runner=failing_runner,
        )
    assert len(removed) == 1
