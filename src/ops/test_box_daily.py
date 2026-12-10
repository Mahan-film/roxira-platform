"""Offline tests for scripts/ops/ci_box/box_daily/box_daily.py (B7, #1556)."""

from __future__ import annotations

import datetime as dt
import importlib.util
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BOX_DAILY_DIR = ROOT / "scripts/ops/ci_box/box_daily"


def _load_box_daily():
    mod_path = BOX_DAILY_DIR / "box_daily.py"
    spec = importlib.util.spec_from_file_location("_roxira_box_daily", mod_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_summarize_pr_counts_and_format_daily_report(tmp_path):
    bd = _load_box_daily()
    now = dt.datetime(2026, 11, 29, 8, 0, tzinfo=dt.UTC)
    since = now - dt.timedelta(hours=24)
    prs = [
        {
            "number": 101,
            "createdAt": "2026-11-29T02:00:00Z",
            "mergedAt": "2026-11-29T03:00:00Z",
            "headRefName": "agent/antigravity-l7-user/1553-probe",
            "labels": [{"name": "lane:L7"}],
        },
        {
            "number": 102,
            "createdAt": "2026-11-29T04:00:00Z",
            "mergedAt": None,
            "headRefName": "agent/antigravity-l5-user/1500-ledger",
            "labels": [],
        },
        {
            "number": 103,
            "createdAt": "2026-11-20T04:00:00Z",
            "mergedAt": "2026-11-20T05:00:00Z",
            "headRefName": "agent/antigravity-l7-user/old",
            "labels": [{"name": "lane:L7"}],
        },
    ]
    counts = bd.summarize_pr_counts(prs, since)
    assert counts == {"L5": {"opened": 1, "merged": 0}, "L7": {"opened": 1, "merged": 1}}

    shed_file = tmp_path / "sheds"
    shed_file.write_text("2\n", encoding="utf-8")
    assert bd.collect_sheds(shed_file) == 2

    body = bd.format_daily_report(
        date_str="2026-11-29",
        health_line="v1 t=1700000000 proxy=ok reg=ok pypi=ok disk=42",
        pr_counts=counts,
        sheds=2,
        failed_units=["roxira-foo.service"],
    )
    assert body.startswith("BOX: daily 2026-11-29\n")
    assert "L5: +1/merged 0, L7: +1/merged 1" in body
    assert "- sheds: 2" in body
    assert "- failed units: roxira-foo.service" in body


def test_dedupe_marker_and_remote_comment_fixture(tmp_path):
    bd = _load_box_daily()
    marker = tmp_path / "box-daily.last"

    def _no_comment_runner(cmd, env=None, stdin_text=None):
        return 0, "BOX: daily 2026-11-28\n", ""

    assert not bd.already_posted_today(
        date_str="2026-11-29",
        marker_path=marker,
        runner=_no_comment_runner,
    )

    def _already_comment_runner(cmd, env=None, stdin_text=None):
        return 0, "BOX: daily 2026-11-29\n- health: `v1 ...`\n", ""

    assert bd.already_posted_today(
        date_str="2026-11-29",
        marker_path=marker,
        runner=_already_comment_runner,
    )

    marker.write_text("2026-11-29\n", encoding="utf-8")
    called = []
    assert bd.already_posted_today(
        date_str="2026-11-29",
        marker_path=marker,
        runner=lambda *a, **k: called.append(1) or (0, "", ""),
    )
    assert called == []


def test_post_daily_report_dry_run_and_write_marker(tmp_path):
    bd = _load_box_daily()
    marker = tmp_path / "box-daily.last"
    calls = []

    def _runner(cmd, env=None, stdin_text=None):
        calls.append((cmd, stdin_text))
        return 0, "", ""

    rc = bd.post_daily_report(
        "BOX: daily 2026-11-29",
        date_str="2026-11-29",
        marker_path=marker,
        dry_run=True,
        runner=_runner,
    )
    assert rc == 0
    assert calls == []
    assert not marker.exists()

    rc2 = bd.post_daily_report(
        "BOX: daily 2026-11-29",
        date_str="2026-11-29",
        marker_path=marker,
        dry_run=False,
        runner=_runner,
    )
    assert rc2 == 0
    assert len(calls) == 1
    assert marker.read_text(encoding="utf-8").strip() == "2026-11-29"


def test_timer_08_00_and_install_user_dry_run():
    timer_text = (BOX_DAILY_DIR / "roxira-box-daily.timer").read_text(encoding="utf-8")
    assert "OnCalendar=*-*-* 08:00" in timer_text
    assert "Persistent=true" in timer_text

    proc = subprocess.run(
        ["bash", str(BOX_DAILY_DIR / "install_user.sh"), "--dry-run"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0
    assert "[dry-run]" in proc.stdout
    assert "roxira-box-daily.timer" in proc.stdout
