"""Offline unit tests for scripts/infra/valkey_next."""

from __future__ import annotations

import socket
import threading
from datetime import datetime, timezone
from pathlib import Path

from cutover_valkey import BURN_IN_UNLOCK_UTC, audit_compose_file, build_plan, probe_resp_endpoint

COMPOSE_PATH = Path(__file__).with_name("docker-compose.valkey.yml")


def test_compose_audit_passes_hardening_and_aof_checks() -> None:
    res = audit_compose_file(COMPOSE_PATH)
    assert res["ok"] is True, res
    assert res["missing_flags"] == []


def test_apply_is_hard_blocked_before_burn_in_unlock() -> None:
    before = datetime(2026, 12, 16, 14, 7, 25, tzinfo=timezone.utc)
    code, report = build_plan(COMPOSE_PATH, apply=True, now_utc=before)
    assert code == 2
    assert report["status"] == "BLOCKED_BY_BURN_IN"
    assert report["burn_in_active"] is True
    assert report["burn_in_seconds_remaining"] == 1


def test_dry_run_succeeds_during_burn_in_and_apply_unlocks_after() -> None:
    before = datetime(2026, 12, 15, 7, 0, 0, tzinfo=timezone.utc)
    code_dry, report_dry = build_plan(COMPOSE_PATH, apply=False, now_utc=before)
    assert code_dry == 0
    assert report_dry["status"] == "DRY_RUN_OK"

    after = BURN_IN_UNLOCK_UTC
    code_apply, report_apply = build_plan(COMPOSE_PATH, apply=True, now_utc=after)
    assert code_apply == 0
    assert report_apply["status"] == "READY_TO_APPLY"
    assert report_apply["burn_in_active"] is False


def test_probe_resp_endpoint_validates_ping_and_lua_eval() -> None:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    port = srv.getsockname()[1]
    srv.listen(1)

    def _serve() -> None:
        conn, _ = srv.accept()
        with conn:
            conn.recv(256)
            conn.sendall(b"+PONG\r\n")
            conn.recv(256)
            conn.sendall(b"+PONG\r\n")
        srv.close()

    t = threading.Thread(target=_serve, daemon=True)
    t.start()
    probe = probe_resp_endpoint("127.0.0.1", port, timeout_s=2.0)
    t.join(timeout=2.0)

    assert probe["reachable"] is True
    assert probe["ping_ok"] is True
    assert probe["lua_eval_ok"] is True
    assert probe["error"] is None
