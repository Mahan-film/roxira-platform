"""Tests for scripts/dev/live_state.py (model-free live snapshot for new sessions). No network."""

import datetime as dt
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def ls():
    spec = importlib.util.spec_from_file_location("live_state", ROOT / "scripts/dev/live_state.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _iso(delta: dt.timedelta) -> str:
    return (dt.datetime.now(dt.UTC) - delta).isoformat()


def test_age_buckets(ls):
    assert ls.age(_iso(dt.timedelta(minutes=5))) == "5m"
    assert ls.age(_iso(dt.timedelta(hours=3))) == "3h"
    assert ls.age(_iso(dt.timedelta(days=3))) == "3d"
    assert ls.age(None) == "?"
    assert ls.age("not a date") == "?"


def test_expiry_days_parses_openssl_and_curl_formats(ls):
    future = dt.datetime.now(dt.UTC) + dt.timedelta(days=40, hours=1)
    s = future.strftime("%b %d %H:%M:%S %Y GMT")
    assert ls._expiry_days(s) == "40"
    assert ls._expiry_days("garbage") == "?"


def test_render_with_all_sources_missing_never_raises(ls):
    out = ls.render({}, want_prod=True, want_sites=True)
    assert "main: unavailable" in out
    assert "prod: unavailable" in out


def test_render_flags_a_stale_box_heartbeat_and_counts_holds(ls):
    stale = int((dt.datetime.now(dt.UTC) - dt.timedelta(days=2)).timestamp())
    res = {
        "main": {"sha": "a" * 40, "date": _iso(dt.timedelta(minutes=1)), "msg": "feat: x"},
        "vis": {"visibility": "PUBLIC"},
        "prs": [
            {
                "number": 1,
                "title": "[needs owner] ci: y",
                "isDraft": False,
                "labels": [{"name": "merge-queue"}],
                "mergeStateStatus": "CLEAN",
                "updatedAt": _iso(dt.timedelta(hours=1)),
            },
            {
                "number": 2,
                "title": "z",
                "isDraft": True,
                "labels": [{"name": "do-not-merge"}],
                "mergeStateStatus": "DIRTY",
                "updatedAt": _iso(dt.timedelta(hours=1)),
            },
        ],
        "queue": [],
        "runners": [{"name": "roxira-ci", "status": "offline", "busy": False}],
        "vars": [
            {
                "name": "CI_BOX_HEARTBEAT",
                "value": f"{stale} 1 1",
                "updated_at": _iso(dt.timedelta(days=2)),
            },
            {"name": "CI_RUNNER_MODE", "value": "main", "updated_at": _iso(dt.timedelta(days=9))},
        ],
        "prod": {
            "head": "a" * 40,
            "deploy_result": "ok",
            "deploy_time": "2026-11-28T21:00",
            "deploy_target": "a" * 40,
            "disk": "75%",
            "mem_used_mb": "5000",
            "mem_total_mb": "7680",
            "swap_used_mb": "4096",
            "containers": "20",
            "unhealthy": "",
            "failed_units": "",
            "uptime": "up 1 week",
        },
        "sites": [("roxira.net", "200", "49")],
    }
    out = ls.render(res, want_prod=True, want_sites=True)
    assert "repo PUBLIC" in out
    assert "open PRs 2" in out and "[needs owner] 1" in out and "drafts 1" in out
    assert "merge-queue 1" in out and "do-not-merge 1" in out
    assert "merge queue: empty" in out
    assert "box looks DOWN" in out
    assert "(== main)" in out
    assert "roxira.net 200 (TLS 49d)" in out


def test_prod_probe_prints_only_fixed_keys(ls):
    keys = {
        line.split("=", 1)[0].replace('echo "', "").strip()
        for line in ls.PROD_PROBE.splitlines()
        if line.strip().startswith('echo "')
    }
    assert keys <= {"head", "dirty", "disk", "containers", "unhealthy", "failed_units", "uptime"}


def test_lane_section_takes_the_lanes_heading_block(ls):
    body = "## WAVE 41\n#### 1. L1 - CI\n- a\n#### 2. L5 - Ledger\n- fix #1441\n*Done when:* x\n#### 3. L6\n- b\n"
    rows = ls._lane_section(body, "L5", ls._lane_re("L5"))
    assert rows[0].startswith("#### 2. L5") and "- fix #1441" in rows and "- b" not in rows
    assert ls._lane_section(body, "L1", ls._lane_re("L1"))[1] == "- a"


def test_lane_regex_does_not_match_longer_lane_ids(ls):
    rx = ls._lane_re("L1")
    assert rx.search("lane L1 fixes") and not rx.search("lane L11 and L12")


def test_render_lane_flags_wip_cap(ls):
    prs = [{"number": n, "title": "t", "labels": [], "mergeStateStatus": "CLEAN"} for n in range(8)]
    prs[0]["mergeStateStatus"] = "DIRTY"
    out = ls.render_lane(
        {
            "lane": "L5",
            "prs": prs,
            "issues": [],
            "wave_title": "## WAVE 41",
            "wave_rows": ["#### 2. L5"],
            "hub_rows": [],
            "claims_2h": [],
        }
    )
    assert "AT CAP" in out and "repair #0 [DIRTY]" in out


def test_render_parses_ci_box_health_and_handles_malformed(ls):
    now_epoch = int(dt.datetime.now(dt.UTC).timestamp())
    valid_health = (
        f"v1 t={now_epoch - 300} proxy=ok reg=ok pypi=fail disk=42 srv=38 ram=24 "
        "phone=up sip=yes gate=run mirror=2026-11-29 restic=2026-11-28 "
        "export=2026-11-29 drill=2026-11-25"
    )
    res = {
        "vars": [
            {
                "name": "CI_RUNNER_MODE",
                "value": "main",
                "updated_at": _iso(dt.timedelta(minutes=5)),
            },
            {
                "name": "CI_BOX_HEARTBEAT",
                "value": f"{now_epoch - 60} 2 0",
                "updated_at": _iso(dt.timedelta(minutes=1)),
            },
            {
                "name": "CI_BOX_HEALTH",
                "value": valid_health,
                "updated_at": _iso(dt.timedelta(minutes=5)),
            },
        ],
        "runners": [{"name": "box-1", "status": "online"}],
    }
    out = ls.render(res, want_prod=False, want_sites=False)
    assert "health 5m: proxy=ok reg=ok pypi=fail disk=42% srv=38% ram=24G" in out
    assert "phone=up sip=yes gate=run mirror=2026-11-29 restic=2026-11-28" in out
    assert "health invalid" not in out

    bad_res = {
        "vars": [
            {
                "name": "CI_RUNNER_MODE",
                "value": "main",
                "updated_at": _iso(dt.timedelta(minutes=5)),
            },
            {
                "name": "CI_BOX_HEALTH",
                "value": "corrupt; payload",
                "updated_at": _iso(dt.timedelta(minutes=5)),
            },
        ],
        "runners": [],
    }
    bad_out = ls.render(bad_res, want_prod=False, want_sites=False)
    assert "health invalid" in bad_out


def test_src_vars_queries_box_health_variable(ls, monkeypatch):
    seen = []
    monkeypatch.setattr(ls, "gh_json", lambda args: seen.append(args) or [])
    ls.src_vars()
    assert seen and "BOX_HEALTH" in " ".join(seen[0])
