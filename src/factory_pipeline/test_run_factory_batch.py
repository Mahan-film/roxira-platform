"""Unit tests for scripts/dev/run_factory_batch.py (Wave 4)."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

batch_mod = None


@pytest.fixture(scope="session", autouse=True)
def _load_batch():
    global batch_mod
    if batch_mod is None:
        path = Path(__file__).resolve().parents[2] / "scripts" / "dev" / "run_factory_batch.py"
        spec = importlib.util.spec_from_file_location("run_factory_batch_mod", path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["run_factory_batch_mod"] = mod
        spec.loader.exec_module(mod)
        batch_mod = mod
    return batch_mod


def test_wave_planner_parallelizes_disjoint_and_serializes_overlapping_paths():
    specs = [
        batch_mod.BatchIssueSpec(1, "A", ("src/a",)),
        batch_mod.BatchIssueSpec(2, "B", ("src/b",)),
        batch_mod.BatchIssueSpec(3, "A-child", ("src/a/sub.py",)),
        batch_mod.BatchIssueSpec(4, "Unscoped", ()),
    ]
    waves, notes = batch_mod.plan_execution_waves(specs, max_parallel=2)
    assert [[s.issue for s in w] for w in waves] == [[1, 2], [3], [4]]
    assert any("serialized alone" in n for n in notes)


def test_batch_enforces_max_usd_budget_and_redacts_secrets(tmp_path):
    secret_val = "sk-" + ("b" * 24)
    specs = [
        batch_mod.BatchIssueSpec(10, "First", ("src/x",), estimated_usd=0.30),
        batch_mod.BatchIssueSpec(11, "Second", ("src/x/y.py",), estimated_usd=0.30),
        batch_mod.BatchIssueSpec(12, "Third", ("src/z",), estimated_usd=0.30),
    ]

    def fake_exec(spec, *, executor, apply_mode, repo_dir, env_file):
        return {
            "status": "pr-opened",
            "issue": spec.issue,
            "provider": "pool",
            "model": "pool/agent-strong-free",
            "cost_usd": 0.45,
            "pr_url": f"[https://github.com/Mahan-film/roxira-platform/pull/](https://github.com/Mahan-film/roxira-platform/pull/){1000 + spec.issue}",
            "detail": f"debug {secret_val}",
        }

    report = batch_mod.run_batch(
        specs,
        executor="opencode",
        apply_mode=True,
        max_batch_usd=0.60,
        max_parallel=1,
        repo_dir=tmp_path,
        secret_env={"OPENROUTER_API_KEY": secret_val},
        issue_executor=fake_exec,
    )
    assert report["mode"] == "apply"
    statuses = {r["issue"]: r["status"] for r in report["results"]}
    assert statuses[10] == "pr-opened"
    assert statuses[11] == "skipped-budget"
    assert statuses[12] == "skipped-budget"
    assert secret_val not in json.dumps(report)

    md = batch_mod.render_markdown_report(report)
    assert "# Factory V3 Batch Report" in md
    assert secret_val not in md
