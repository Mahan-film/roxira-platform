"""Unit tests for Factory v2 upgrades in agent_runner.py (F1).

Loads agent_runner.py dynamically inside a session fixture to satisfy
src/test_ci_quarantine_guard.py (no module-level side effects).
"""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

agent_runner = None


@pytest.fixture(scope="session", autouse=True)
def _load_agent_runner():
    global agent_runner
    if agent_runner is None:
        module_path = (
            Path(__file__).resolve().parents[2]
            / "output_apps"
            / "ecosystem_core"
            / "src"
            / "factory"
            / "agent_runner.py"
        )
        spec = importlib.util.spec_from_file_location("agent_runner_v2_mod", module_path)
        module = importlib.util.module_from_spec(spec)
        sys.modules["agent_runner_v2_mod"] = module
        spec.loader.exec_module(module)
        agent_runner = module
    return agent_runner


def test_ci_box_runtime_requires_worktree_fail_closed():
    assert agent_runner.resolve_runtime_gate({"AGENT_RUNTIME": "github-actions"}, use_worktree=False) == (
        True,
        "github-actions",
    )
    assert agent_runner.resolve_runtime_gate(
        {"AGENT_RUNTIME": "ci-box", "AGENT_USE_WORKTREE": "1"}, use_worktree=True
    ) == (True, "ci-box")
    assert agent_runner.resolve_runtime_gate(
        {"AGENT_RUNTIME": "ci-box", "AGENT_USE_WORKTREE": "0"}, use_worktree=False
    ) == (False, "refused-ci-box-requires-worktree")
    assert agent_runner.resolve_runtime_gate(
        {"AGENT_RUNTIME": "ci-box", "AGENT_USE_WORKTREE": "1"}, use_worktree=False
    ) == (False, "refused-ci-box-requires-worktree")
    assert agent_runner.resolve_runtime_gate({"AGENT_RUNTIME": ""}, use_worktree=True) == (
        False,
        "refused-not-actions",
    )


def test_claude_executor_headless_json_invocation(tmp_path, monkeypatch):
    seen = {}

    def fake_run_cmd(args, cwd=None, timeout=None, env=None):
        seen["args"] = args
        seen["env"] = env
        return subprocess.CompletedProcess(
            args=args,
            returncode=0,
            stdout='{"usage":{"input_tokens":100,"output_tokens":50},"total_cost_usd":0.002}',
            stderr="",
        )

    monkeypatch.setattr(agent_runner, "run_cmd", fake_run_cmd)
    res = agent_runner.run_executor(
        "claude", tmp_path, "fix issue", "pool/agent-strong-free", 60, {"PATH": "/usr/bin"}
    )
    assert res.returncode == 0
    assert seen["args"][:4] == ["claude", "-p", "fix issue", "--output-format"]
    assert "json" in seen["args"]


def test_process_one_issue_self_heal_succeeds_on_round_1(tmp_path, monkeypatch):
    wt = tmp_path / "wt"
    wt.mkdir()
    kp_val = "aaaa" * 4
    monkeypatch.setenv("AGENT_RUNTIME", "ci-box")
    monkeypatch.setenv("AGENT_USE_WORKTREE", "1")
    monkeypatch.setenv("KEYPOOL_MASTER_KEY", kp_val)

    monkeypatch.setattr(agent_runner.provider_pool, "probe_keypool", lambda *a, **k: True)
    monkeypatch.setattr(agent_runner, "create_worktree", lambda *a, **k: wt)
    monkeypatch.setattr(agent_runner, "remove_worktree", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "changed_files", lambda *a, **k: ["src/demo.py"])
    monkeypatch.setattr(agent_runner, "run_quality_checks", lambda *a, **k: (True, "py_compile OK"))
    monkeypatch.setattr(agent_runner, "push_branch", lambda *a, **k: None)
    monkeypatch.setattr(
        agent_runner,
        "create_pull_request",
        lambda *a, **k: {"html_url": "https://github.com/Mahan-film/roxira-platform/pull/2026"},
    )
    monkeypatch.setattr(agent_runner, "comment_on_issue", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "add_labels", lambda *a, **k: None)
    monkeypatch.setattr(
        agent_runner,
        "run_cmd",
        lambda args, **kw: subprocess.CompletedProcess(args=args, returncode=0, stdout="", stderr=""),
    )

    prompts_seen: list[str] = []

    def fake_opencode(path, prompt, model, timeout, env):
        prompts_seen.append(prompt)
        return subprocess.CompletedProcess(
            args=["opencode"],
            returncode=0,
            stdout='{"usage":{"input_tokens":400,"output_tokens":150},"cost_usd":0.001}',
            stderr="",
        )

    ci_calls = {"n": 0}

    def fake_ci(path, cmd):
        ci_calls["n"] += 1
        if ci_calls["n"] == 1:
            return False, "pytest failed: AssertionError in test_demo"
        return True, "local_ci OK"

    monkeypatch.setattr(agent_runner, "run_opencode", fake_opencode)
    monkeypatch.setattr(agent_runner, "run_local_ci", fake_ci)

    cfg = agent_runner.RunnerConfig(
        github_token="tttt",
        keypool_master_key=kp_val,
        ledger_path=tmp_path / "ledger.jsonl",
        lock_dir=tmp_path / "locks",
        worktrees_root=tmp_path / "wts",
        use_worktree=True,
        self_heal_max_rounds=2,
    )
    res = agent_runner.process_one_issue(
        {"number": 42, "title": "Fix self heal", "body": "Details"},
        cfg,
        Path(__file__).resolve().parents[2],
    )
    assert res["status"] == "pr-opened"
    assert res["provider"] == "pool"
    assert res["self_heal_rounds"] == 1
    assert res["ci_passed"] is True
    assert res["tokens_in"] == 800
    assert res["tokens_out"] == 300
    assert res["cost_usd"] == 0.002
    assert len(res["cost_breakdown"]) == 2
    assert "SELF-HEAL ROUND 1/2" in prompts_seen[1]


def test_process_one_issue_failover_rotates_on_429(tmp_path, monkeypatch):
    wt = tmp_path / "wt2"
    wt.mkdir()
    kp_val = "aaaa" * 4
    or_val = "bbbb" * 4
    monkeypatch.setenv("AGENT_RUNTIME", "ci-box")
    monkeypatch.setenv("AGENT_USE_WORKTREE", "1")
    monkeypatch.setenv("KEYPOOL_MASTER_KEY", kp_val)
    monkeypatch.setenv("OPENROUTER_API_KEY_AGENTS", or_val)

    monkeypatch.setattr(agent_runner.provider_pool, "probe_keypool", lambda *a, **k: True)
    monkeypatch.setattr(agent_runner, "openrouter_key_usage", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "create_worktree", lambda *a, **k: wt)
    monkeypatch.setattr(agent_runner, "remove_worktree", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "changed_files", lambda *a, **k: ["src/ok.py"])
    monkeypatch.setattr(agent_runner, "run_quality_checks", lambda *a, **k: (True, "ok"))
    monkeypatch.setattr(agent_runner, "run_local_ci", lambda *a, **k: (True, "local_ci OK"))
    monkeypatch.setattr(agent_runner, "push_branch", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "create_pull_request", lambda *a, **k: {"html_url": "https://example/pr/1"})
    monkeypatch.setattr(agent_runner, "comment_on_issue", lambda *a, **k: None)
    monkeypatch.setattr(agent_runner, "add_labels", lambda *a, **k: None)
    monkeypatch.setattr(
        agent_runner,
        "run_cmd",
        lambda args, **kw: subprocess.CompletedProcess(args=args, returncode=0, stdout="", stderr=""),
    )

    models_tried: list[str] = []

    def fake_opencode(path, prompt, model, timeout, env):
        models_tried.append(model)
        if len(models_tried) == 1:
            return subprocess.CompletedProcess(args=["opencode"], returncode=1, stdout="", stderr="HTTP 429 rate limit")
        return subprocess.CompletedProcess(args=["opencode"], returncode=0, stdout='{"usage":{"input_tokens":50,"output_tokens":20}}', stderr="")

    monkeypatch.setattr(agent_runner, "run_opencode", fake_opencode)

    cfg = agent_runner.RunnerConfig(
        github_token="tttt",
        keypool_master_key=kp_val,
        openrouter_key=or_val,
        ledger_path=tmp_path / "ledger2.jsonl",
        lock_dir=tmp_path / "locks2",
        worktrees_root=tmp_path / "wts2",
        use_worktree=True,
    )
    res = agent_runner.process_one_issue(
        {"number": 43, "title": "Rotate on 429", "body": ""},
        cfg,
        Path(__file__).resolve().parents[2],
    )
    assert res["status"] == "pr-opened"
    assert len(models_tried) == 2
    assert models_tried[0] == "pool/agent-strong-free"
    assert models_tried[1] == "pool/agent-free-paid"
    assert res["model"] == "pool/agent-free-paid"
