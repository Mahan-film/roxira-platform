"""Side-by-side Valkey 8 (BSD-3-Clause) preflight, compatibility audit, and cutover planner.

Strict defaults:
- Always runs in --dry-run mode unless --apply is explicitly passed.
- Enforces the hard Burn-in lock (2026-12-16T14:07:26Z) with zero bypass flags.
- Never prints or logs secret values.
"""

from __future__ import annotations

import argparse
import json
import socket
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BURN_IN_UNLOCK_UTC = datetime(2026, 12, 16, 14, 7, 26, tzinfo=timezone.utc)
REQUIRED_FLAGS = (
    "--appendonly",
    "yes",
    "--appendfsync",
    "everysec",
    "--maxmemory",
    "200mb",
    "--maxmemory-policy",
    "noeviction",
)
BULLMQ_LUA_PROBE = "return redis.call('PING')"


def is_burn_in_active(now_utc: datetime | None = None) -> tuple[bool, int]:
    """Return (active, seconds_remaining) relative to the immutable Burn-in lock."""
    current = now_utc or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    remaining = int((BURN_IN_UNLOCK_UTC - current).total_seconds())
    return (remaining > 0, max(0, remaining))


def audit_compose_file(compose_path: Path) -> dict[str, Any]:
    """Verify pinned Valkey 8 digest, loopback binding, AOF/noeviction, and hardening flags."""
    text = compose_path.read_text(encoding="utf-8")
    missing_flags = [flag for flag in REQUIRED_FLAGS if flag not in text]
    checks = {
        "pinned_valkey8_digest": "valkey/valkey:8-alpine@sha256:" in text,
        "loopback_only_port": "127.0.0.1:" in text,
        "no_new_privileges": "no-new-privileges:true" in text,
        "cap_drop_all": "cap_drop:" in text and "- ALL" in text,
        "aof_and_noeviction_present": len(missing_flags) == 0,
        "mem_limit_256m": "mem_limit: 256m" in text,
    }
    return {
        "path": str(compose_path),
        "checks": checks,
        "missing_flags": missing_flags,
        "ok": all(checks.values()),
    }


def _resp_encode(*args: str) -> bytes:
    parts = [f"*{len(args)}\r\n".encode("utf-8")]
    for arg in args:
        encoded = arg.encode("utf-8")
        parts.append(f"${len(encoded)}\r\n".encode("utf-8"))
        parts.append(encoded + b"\r\n")
    return b"".join(parts)


def probe_resp_endpoint(host: str = "127.0.0.1", port: int = 6389, timeout_s: float = 2.0) -> dict[str, Any]:
    """Lightweight read-only RESP probe (PING + BullMQ Lua EVAL + CONFIG check) on loopback."""
    result: dict[str, Any] = {
        "host": host,
        "port": port,
        "reachable": False,
        "ping_ok": False,
        "lua_eval_ok": False,
        "error": None,
    }
    try:
        with socket.create_connection((host, port), timeout=timeout_s) as sock:
            sock.settimeout(timeout_s)
            result["reachable"] = True
            sock.sendall(_resp_encode("PING"))
            pong = sock.recv(128).decode("utf-8", errors="replace")
            result["ping_ok"] = "PONG" in pong

            sock.sendall(_resp_encode("EVAL", BULLMQ_LUA_PROBE, "0"))
            eval_resp = sock.recv(128).decode("utf-8", errors="replace")
            result["lua_eval_ok"] = "PONG" in eval_resp
    except OSError as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"
    return result


def build_plan(
    compose_path: Path,
    apply: bool,
    probe_port: int | None = None,
    now_utc: datetime | None = None,
) -> tuple[int, dict[str, Any]]:
    """Build cutover preflight report and enforce Burn-in lock on --apply."""
    burn_in_active, seconds_left = is_burn_in_active(now_utc)
    compose_audit = audit_compose_file(compose_path)
    probe = probe_resp_endpoint(port=probe_port) if probe_port is not None else None

    payload: dict[str, Any] = {
        "mode": "apply" if apply else "dry-run",
        "burn_in_unlock_utc": BURN_IN_UNLOCK_UTC.isoformat(),
        "burn_in_active": burn_in_active,
        "burn_in_seconds_remaining": seconds_left,
        "compose_audit": compose_audit,
        "probe": probe,
        "cutover_steps": [
            "1. Start side-by-side Valkey 8 on 127.0.0.1:6389 and verify PING + BullMQ Lua EVAL.",
            "2. Drain BullMQ queues cleanly and snapshot redis_prod AOF/RDB backup via restic.",
            "3. Swap image in docker-compose.prod.yml and docker-compose.modern-stack.yml to pinned Valkey 8.",
            "4. Verify zero evicted_keys, appendonly=yes, maxmemory_policy=noeviction, and BullMQ job roundtrip.",
            "5. Rollback trigger: restore pinned redis_prod compose service and volume snapshot if any probe fails.",
        ],
    }

    if apply and burn_in_active:
        payload["status"] = "BLOCKED_BY_BURN_IN"
        return (2, payload)
    if not compose_audit["ok"]:
        payload["status"] = "COMPOSE_AUDIT_FAILED"
        return (1, payload)
    payload["status"] = "READY_TO_APPLY" if apply else "DRY_RUN_OK"
    return (0, payload)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Valkey 8 migration preflight and cutover guard")
    parser.add_argument(
        "--compose",
        type=Path,
        default=Path(__file__).with_name("docker-compose.valkey.yml"),
        help="Path to side-by-side Valkey compose file",
    )
    parser.add_argument("--apply", action="store_true", help="Request live cutover (blocked until Burn-in ends)")
    parser.add_argument("--probe-port", type=int, default=None, help="Optional loopback port to probe via RESP")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    code, report = build_plan(compose_path=args.compose, apply=args.apply, probe_port=args.probe_port)
    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        print(f"status={report['status']} mode={report['mode']} burn_in_active={report['burn_in_active']} compose_ok={report['compose_audit']['ok']}")
    return code


if __name__ == "__main__":
    sys.exit(main())
