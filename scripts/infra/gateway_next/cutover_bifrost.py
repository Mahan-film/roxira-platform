#!/usr/bin/env python3
"""Bifrost v2.9.1 Cutover & Instant Rollback Orchestrator (strict --dry-run default).

Enforces an UNBYPASSABLE Burn-In lock (2026-12-16T14:07:26Z) in --apply mode (exit code 2).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import sys
import urllib.error
import urllib.request
from typing import Any

import yaml

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import render_bifrost as rb

BURNIN_LOCK_UTC = dt.datetime(2026, 12, 16, 14, 7, 26, tzinfo=dt.timezone.utc)
EXIT_BURNIN_LOCKED = 2
EXIT_PREFLIGHT_FAILED = 3


def check_burnin_lock(now_utc: dt.datetime | None = None) -> dict[str, Any]:
    now = now_utc or dt.datetime.now(dt.timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=dt.timezone.utc)
    remaining = int((BURNIN_LOCK_UTC - now).total_seconds())
    return {
        "burnin_unlock_utc": BURNIN_LOCK_UTC.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "now_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "burnin_locked": remaining > 0,
        "seconds_remaining": max(0, remaining),
    }


def probe_http_health(url: str, timeout_s: float = 2.0) -> dict[str, Any]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout_s) as resp:
            body = resp.read(512).decode("utf-8", errors="replace")
            return {"url": url, "healthy": 200 <= resp.status < 300, "status": resp.status, "snippet": body[:120]}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {"url": url, "healthy": False, "status": 0, "error": type(exc).__name__}


def validate_compose_file(compose_path: pathlib.Path) -> dict[str, Any]:
    if not compose_path.is_file():
        return {"ok": False, "reason": "compose file missing"}
    doc = yaml.safe_load(compose_path.read_text(encoding="utf-8")) or {}
    svc = (doc.get("services") or {}).get("bifrost") or {}
    image = str(svc.get("image") or "")
    ports = svc.get("ports") or []
    ok = (
        "maximhq/bifrost:v2.9.1" in image
        and "@sha256:" in image
        and svc.get("mem_limit") == "256m"
        and "127.0.0.1:4010:8080" in ports
        and "ALL" in (svc.get("cap_drop") or [])
    )
    return {"ok": ok, "image_pinned": "@sha256:" in image, "mem_limit": svc.get("mem_limit"), "ports": ports}


def run_cutover(
    *,
    pool_path: pathlib.Path,
    env_path: pathlib.Path,
    out_dir: pathlib.Path,
    compose_path: pathlib.Path,
    bifrost_health_url: str,
    apply: bool,
    now_utc: dt.datetime | None = None,
) -> tuple[int, dict[str, Any]]:
    lock_info = check_burnin_lock(now_utc=now_utc)
    pool = yaml.safe_load(pool_path.read_text(encoding="utf-8")) or {}
    env_map = rb.parse_env_file(env_path)
    cfg, meta = rb.build_bifrost_config(pool, set(env_map.keys()))
    compose_check = validate_compose_file(compose_path)
    health_4010 = probe_http_health(bifrost_health_url)

    canary_plan = [
        "1. Run `roxira-ops cutover-check --env-file /opt/roxira_platform/.env --json` and confirm `burnin_locked: false`.",
        "2. Render config: `python3 scripts/infra/gateway_next/render_bifrost.py --env-file /opt/roxira_platform/.env --apply --json`.",
        "3. Start side-by-side container on :4010: `docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml up -d`.",
        "4. Verify `http://127.0.0.1:4010/health` returns HTTP 200 and run `bench_vs_litellm.py --requests 100 --concurrency 8 --docker-rss --format both`.",
        "5. Canary route factory agent calls to `http://127.0.0.1:4010` for 15 minutes and verify error_rate < 1% and RSS < 200 MiB.",
        "6. Promote port binding only after owner sign-off; keep LiteLLM container stopped (not removed) for 24h instant rollback.",
    ]
    rollback_commands = [
        "docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml stop bifrost",
        "docker start roxira_keypool",
        "curl -fsS --noproxy '*' http://127.0.0.1:4000/health/liveliness",
    ]

    report: dict[str, Any] = {
        "mode": "apply" if apply else "dry-run",
        "burnin": lock_info,
        "preflight": {
            "active_providers": meta["active_providers"],
            "total_active_keys": meta["total_active_keys"],
            "keys_per_provider": meta["keys_per_provider"],
            "setup_token_present": meta["setup_token_present"],
            "compose_valid": compose_check,
        },
        "health_4010": health_4010,
        "canary_plan": canary_plan,
        "rollback_commands": rollback_commands,
        "applied": False,
    }

    if apply:
        if lock_info["burnin_locked"]:
            report["blocked_reason"] = (
                f"Burn-in lock active until {lock_info['burnin_unlock_utc']} "
                f"({lock_info['seconds_remaining']}s remaining). Apply refused."
            )
            return EXIT_BURNIN_LOCKED, report
        if not compose_check["ok"] or meta["total_active_keys"] == 0:
            report["blocked_reason"] = "Preflight failed: invalid compose spec or zero active provider keys."
            return EXIT_PREFLIGHT_FAILED, report
        if not health_4010["healthy"]:
            report["blocked_reason"] = "Bifrost :4010 health endpoint is not healthy yet."
            return EXIT_PREFLIGHT_FAILED, report
        rb.main(["--pool", str(pool_path), "--env-file", str(env_path), "--out-dir", str(out_dir), "--apply"])
        report["applied"] = True
        report["rendered_providers"] = len(cfg["providers"])

    return 0, report


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Bifrost cutover & rollback orchestrator (strict --dry-run default).")
    ap.add_argument("--pool", default=str(rb.DEFAULT_POOL))
    ap.add_argument("--env-file", default="/opt/roxira_platform/.env")
    ap.add_argument("--out-dir", default=str(rb.DEFAULT_OUT_DIR))
    ap.add_argument("--compose-file", default=str(HERE / "docker-compose.bifrost.yml"))
    ap.add_argument("--bifrost-health-url", default="http://127.0.0.1:4010/health")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    rc, report = run_cutover(
        pool_path=pathlib.Path(args.pool),
        env_path=pathlib.Path(args.env_file),
        out_dir=pathlib.Path(args.out_dir),
        compose_path=pathlib.Path(args.compose_file),
        bifrost_health_url=args.bifrost_health_url,
        apply=args.apply,
        now_utc=None,
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        status = "BLOCKED" if rc != 0 else ("APPLIED" if report["applied"] else "DRY-RUN OK")
        print(f"cutover-bifrost [{status}]: burnin_locked={report['burnin']['burnin_locked']} keys={report['preflight']['total_active_keys']}")
        if "blocked_reason" in report:
            print(f"reason: {report['blocked_reason']}", file=sys.stderr)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
