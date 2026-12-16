from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

from src.factory_pipeline.factory_telemetry import (
    collect_factory_telemetry,
    render_dashboard_markdown,
)


def test_collect_telemetry_aggregates_three_lanes_and_batch_metrics(tmp_path):
    docs_ops = tmp_path / "docs" / "ops"
    docs_ops.mkdir(parents=True)
    (docs_ops / "LEDGER_LANE1_CORE.md").write_text(
        "| Wave | PR | Branch | Status |\n"
        "| --- | --- | --- | --- |\n"
        "| W1 | `#1792` | `agent/l1/smoke` | `OPEN` |\n",
        encoding="utf-8",
    )
    (docs_ops / "LEDGER_LANE3_FACTORY.md").write_text(
        "| موج / بسته | PR | شاخه | پایه | مایگریشن | وضعیت |\n"
        "| --- | --- | --- | --- | --- | --- |\n"
        "| **موج ۲** | `#1794` | `agent/mahan/factory-v2-autonomous-and-dbos` | `main` | `1789900111000` | `OPEN` |\n"
        "| **موج ۳** | `#1795` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `main` | `1789900112000` | `OPEN` |\n",
        encoding="utf-8",
    )

    reports = tmp_path / "reports"
    reports.mkdir()
    (reports / "batch_01.json").write_text(
        json.dumps(
            {
                "mode": "apply",
                "results": [
                    {
                        "issue": 10,
                        "status": "pr-opened",
                        "provider": "pool",
                        "model": "pool/agent-strong-free",
                        "self_heal_rounds": 0,
                        "cost_usd": 0.02,
                        "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/2001",
                    },
                    {
                        "issue": 11,
                        "status": "pr-opened",
                        "provider": "openrouter",
                        "model": "openrouter/test",
                        "self_heal_rounds": 2,
                        "cost_usd": 0.08,
                        "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/2002",
                    },
                    {
                        "issue": 12,
                        "status": "failed",
                        "provider": "openrouter",
                        "model": "openrouter/test",
                        "self_heal_rounds": 2,
                        "cost_usd": 0.05,
                        "pr_url": "",
                    },
                    {
                        "issue": 13,
                        "status": "dry-run",
                        "provider": "pool",
                        "self_heal_rounds": 0,
                        "cost_usd": 0.0,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    tel = collect_factory_telemetry(docs_ops_dir=docs_ops, reports_dir=reports)
    assert tel["lanes"]["lane1"]["pr_count"] == 1
    assert tel["lanes"]["lane2"]["pr_count"] == 0
    assert tel["lanes"]["lane3"]["pr_count"] == 2
    assert tel["lanes"]["lane3"]["open_prs"] == 2

    s = tel["summary"]
    assert s["runs_total"] == 3  # dry-run excluded
    assert s["succeeded_total"] == 2
    assert s["prs_opened"] == 2
    assert s["first_pass_success_count"] == 1
    assert round(s["first_pass_success_rate"], 4) == 0.3333
    assert round(s["avg_self_heal_rounds"], 3) == 1.333
    assert round(s["total_cost_usd"], 4) == 0.15
    assert round(s["avg_cost_per_pr_usd"], 4) == 0.075

    md = render_dashboard_markdown(tel)
    assert "# Roxira Factory Telemetry Dashboard" in md
    assert "LANE3" in md
    assert "33.3%" in md


def test_factory_dashboard_cli_outputs_json_and_markdown(tmp_path):
    cli_path = Path(__file__).resolve().parents[2] / "scripts" / "dev" / "factory_dashboard.py"
    spec = importlib.util.spec_from_file_location("factory_dashboard_cli", cli_path)
    cli = importlib.util.module_from_spec(spec)
    sys.modules["factory_dashboard_cli"] = cli
    spec.loader.exec_module(cli)

    out_json = tmp_path / "dash.json"
    out_md = tmp_path / "dash.md"
    rc = cli.main(
        [
            "--docs-ops-dir",
            str(Path(__file__).resolve().parents[2] / "docs" / "ops"),
            "--format",
            "json",
            "--output-json",
            str(out_json),
            "--output-md",
            str(out_md),
        ]
    )
    assert rc == 0
    parsed = json.loads(out_json.read_text(encoding="utf-8"))
    assert parsed["lanes"]["lane3"]["pr_count"] >= 3
    assert "# Roxira Factory Telemetry Dashboard" in out_md.read_text(encoding="utf-8")
def test_telemetry_handles_jsonl_malformed_files_and_redacts_secrets(tmp_path):
    docs_ops = tmp_path / "docs" / "ops"
    docs_ops.mkdir(parents=True)
    secret_tok = "sk-" + ("q" * 24)
    (docs_ops / "LEDGER_LANE2_GATEWAY.md").write_text(
        "| Wave | PR | Branch | Status |\n"
        "| --- | --- | --- | --- |\n"
        f"| W2 | `#1793` | `agent/l2/bifrost-{secret_tok}` | `MERGED` |\n",
        encoding="utf-8",
    )

    reports = tmp_path / "reports"
    reports.mkdir()
    (reports / "broken.json").write_text("{not-valid-json", encoding="utf-8")
    (reports / "ledger.jsonl").write_text(
        json.dumps({"issue": 50, "status": "pr-opened", "provider": "pool", "self_heal_rounds": 0, "cost_usd": 0.01, "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/5050"}) + "\n"
        + "{corrupt-line}\n"
        + json.dumps({"issue": 51, "status": "pr-opened", "provider": "pool", "self_heal_rounds": 1, "cost_usd": 0.03, "pr_url": "https://github.com/Mahan-film/roxira-platform/pull/5051"}) + "\n",
        encoding="utf-8",
    )

    tel = collect_factory_telemetry(docs_ops_dir=docs_ops, reports_dir=reports)
    assert tel["lanes"]["lane2"]["pr_count"] == 1
    assert tel["summary"]["runs_total"] == 2
    assert tel["summary"]["prs_opened"] == 2
    assert tel["summary"]["first_pass_success_rate"] == 0.5
    assert tel["summary"]["avg_self_heal_rounds"] == 0.5
    assert round(tel["summary"]["avg_cost_per_pr_usd"], 4) == 0.02

    md = render_dashboard_markdown(tel)
    assert secret_tok not in md
    assert "LANE2" in md
