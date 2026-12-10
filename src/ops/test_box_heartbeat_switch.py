"""Offline fake-clock tests for scripts/ci/check_box_heartbeat.py and its workflow (#1554)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import yaml

from scripts.ci import check_box_heartbeat as cb

ROOT = Path(__file__).resolve().parents[2]


class FakeClock:
    def __init__(self, start: float) -> None:
        self.t = float(start)

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class FakeIssueCommentsApi:
    def __init__(self) -> None:
        self.comments: list[dict[str, Any]] = []
        self._next_id = 100

    def list_comments(self, repo: str, issue: int) -> list[dict[str, Any]]:
        return list(self.comments)

    def create_comment(self, repo: str, issue: int, body: str) -> dict[str, Any]:
        self._next_id += 1
        row = {"id": self._next_id, "body": body}
        self.comments.append(row)
        return dict(row)

    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]:
        for row in self.comments:
            if row["id"] == comment_id:
                row["body"] = body
                return dict(row)
        raise KeyError(comment_id)


def test_stale_alert_dedupes_edits_and_closes_loop_with_resolved():
    t0 = 1_764_140_000  # 2025-11-26T...Z fixed epoch
    clock = FakeClock(t0 + 1800)  # +30m -> fresh
    api = FakeIssueCommentsApi()
    hb = f"{t0} 1 1"

    # At +30m and exact +60m boundary: fresh, nothing posted.
    r1 = cb.reconcile_heartbeat(hb, api=api, clock=clock)
    assert r1["status"] == "fresh" and r1["action"] == "noop_fresh"
    clock.advance(1800)  # +60m exact
    r2 = cb.reconcile_heartbeat(hb, api=api, clock=clock)
    assert r2["status"] == "fresh" and r2["action"] == "noop_fresh"
    assert api.comments == []

    # At +61m: stale -> posts ONE comment starting with ALERT: box heartbeat stale since <UTC>.
    clock.advance(60)
    r3 = cb.reconcile_heartbeat(hb, api=api, clock=clock)
    assert r3["status"] == "stale" and r3["action"] == "create_alert"
    assert len(api.comments) == 1
    assert api.comments[0]["body"].startswith(f"ALERT: box heartbeat stale since {cb.format_utc(t0)}")
    first_id = api.comments[0]["id"]

    # Another 30m later still stale: EDITS the open alert in place (no duplicate comments).
    clock.advance(1800)
    r4 = cb.reconcile_heartbeat(hb, api=api, clock=clock)
    assert r4["status"] == "stale" and r4["action"] == "update_alert"
    assert r4["comment_id"] == first_id
    assert len(api.comments) == 1
    assert "91.0 min" in api.comments[0]["body"]

    # Box comes back with a fresh heartbeat: edits open alert to RESOLVED, closing the loop.
    clock.advance(300)
    fresh_hb = f"{int(clock()) - 120} 2 2"
    r5 = cb.reconcile_heartbeat(fresh_hb, api=api, clock=clock)
    assert r5["status"] == "fresh" and r5["action"] == "resolve_alert"
    assert r5["comment_id"] == first_id
    assert len(api.comments) == 1
    assert api.comments[0]["body"].startswith("RESOLVED:")
    assert cb.format_utc(t0) in api.comments[0]["body"]

    # Subsequent fresh tick does nothing; a later second outage creates a new second comment.
    clock.advance(1800)
    r6 = cb.reconcile_heartbeat(f"{int(clock()) - 60} 2 2", api=api, clock=clock)
    assert r6["action"] == "noop_fresh"
    clock.advance(7200)
    r7 = cb.reconcile_heartbeat(f"{int(clock()) - 4000} 0 0", api=api, clock=clock)
    assert r7["action"] == "create_alert" and len(api.comments) == 2


def test_invalid_heartbeat_and_future_skew_safe_defaults():
    api = FakeIssueCommentsApi()
    for bad in ("", "   ", "not-an-epoch 1 1", "0 1 1"):
        res = cb.reconcile_heartbeat(bad, api=api, now=1_764_145_000)
        assert res["action"] == "noop_invalid"
    skew = cb.reconcile_heartbeat("1764145030 1 1", api=api, now=1_764_145_000)
    assert skew["status"] == "fresh" and skew["age_seconds"] == 0


def test_cli_dry_run_prints_json_decision(capsys, monkeypatch):
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    rc = cb.main(
        ["--heartbeat", "1764140000 1 1", "--now", "1764144000", "--dry-run", "--json"],
    )
    assert rc == 0
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["status"] == "stale"
    assert payload["action"] == "dry_run_create_alert"


def test_workflow_schedule_runner_and_dry_run_step():
    wf = yaml.safe_load((ROOT / ".github/workflows/box-heartbeat-watchdog.yml").read_text(encoding="utf-8"))
    on_cfg = wf.get("on") or wf.get(True)
    assert {"cron": "*/30 * * * *"} in on_cfg["schedule"]
    assert wf["permissions"] == {"contents": "read"}
    job = wf["jobs"]["watchdog"]
    assert job["runs-on"] == "ubuntu-slim"
    assert job["permissions"] == {"contents": "read", "issues": "write"}
    steps = job["steps"]
    assert any("--dry-run" in (s.get("run") or "") for s in steps)
    assert any("vars.CI_BOX_HEARTBEAT" in str((s.get("env") or {})) for s in steps)
