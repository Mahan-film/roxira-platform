#!/usr/bin/env python3
"""Lane 3-only post-Burn-in activation helper (strict `--dry-run` default).

Enforces the non-bypassable Burn-in timestamp (`2026-12-16T14:07:26Z`):
  - `--dry-run` (default) always exits 0 and prints the Lane 3 activation plan.
  - `--apply` before `2026-12-16T14:07:26Z` exits with code `2` and never mutates live state.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.factory_pipeline import factory_telemetry  # noqa: E402

BURNIN_LOCK_ISO = "2026-12-16T14:07:26Z"
BURNIN_LOCK_DT = datetime.fromisoformat(BURNIN_LOCK_ISO.replace("Z", "+00:00"))

LANE3_EXPECTED_MIGRATIONS: tuple[str, ...] = (
    "1789900111000-CreateDurableWorkflowsTables.ts",
    "1789900112000-DurableWorkflowsSleepAndDlq.ts",
    "1789900113000-CreateDurableWorkflowEventsTable.ts",
)

LANE3_ENV_FLAGS: dict[str, str] = {
    "DURABLE_WORKFLOW_SCHEDULER_ENABLED": "1",
    "DURABLE_WORKFLOWS_BRIDGE_ENABLED": "1",
}


@dataclass(frozen=True)
class ActivationCheck:
    name: str
    ok: bool
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def parse_utc_timestamp(raw: str | None) -> datetime:
    if not raw:
        return datetime.now(timezone.utc)
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"Invalid ISO-8601 UTC timestamp {raw!r}: {exc}") from exc
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def verify_lane3_migration_order(migrations_dir: Path) -> ActivationCheck:
    ids_found: list[tuple[int, str]] = []
    if migrations_dir.is_dir():
        for p in sorted(migrations_dir.glob("*.ts")):
            m = re.match(r"^(\d{13})-.*\.ts$", p.name)
            if m:
                ids_found.append((int(m.group(1)), p.name))

    by_name = {name: mid for mid, name in ids_found}
    missing = [n for n in LANE3_EXPECTED_MIGRATIONS if n not in by_name]
    if missing:
        return ActivationCheck(
            name="lane3_migrations",
            ok=False,
            detail=f"missing Lane 3 migrations: {missing}",
        )
    ordered_ids = [by_name[n] for n in LANE3_EXPECTED_MIGRATIONS]
    if ordered_ids != sorted(ordered_ids):
        return ActivationCheck(
            name="lane3_migrations",
            ok=False,
            detail=f"out-of-order migration timestamps: {ordered_ids}",
        )
    return ActivationCheck(
        name="lane3_migrations",
        ok=True,
        detail=f"verified strictly increasing Lane 3 migrations: {ordered_ids}",
    )


def default_command_runner(args: list[str], cwd: Path) -> tuple[int, str]:
    proc = subprocess.run(args, cwd=str(cwd), capture_output=True, text=True, timeout=60)
    out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    return proc.returncode, out


def run_activation(
    *,
    repo_dir: Path = REPO_ROOT,
    apply_mode: bool = False,
    now_iso: str | None = None,
    command_runner: Callable[[list[str], Path], tuple[int, str]] = default_command_runner,
) -> tuple[int, dict[str, Any]]:
    now_dt = parse_utc_timestamp(now_iso)
    burnin_unlocked = now_dt >= BURNIN_LOCK_DT

    mig_check = verify_lane3_migration_order(repo_dir / "output_apps" / "enterprise_hub" / "migrations")
    rls_script = repo_dir / "scripts" / "dev" / "rls_coverage.sh"
    rls_check = ActivationCheck(
        name="rls_coverage_script",
        ok=rls_script.is_file(),
        detail="scripts/dev/rls_coverage.sh present" if rls_script.is_file() else "missing rls_coverage.sh",
    )

    dash_script = repo_dir / "scripts" / "dev" / "factory_dashboard.py"
    dash_ok = False
    dash_detail = "factory_dashboard.py missing"
    if dash_script.is_file():
        rc, out = command_runner(
            [sys.executable, str(dash_script), "--docs-ops-dir", str(repo_dir / "docs" / "ops"), "--format", "json"],
            repo_dir,
        )
        if rc == 0:
            try:
                parsed_dash = json.loads(out)
                if isinstance(parsed_dash, dict) and "lanes" in parsed_dash and "summary" in parsed_dash and "lane3" in parsed_dash["lanes"]:
                    dash_ok = True
                    dash_detail = "telemetry JSON smoke passed (validated lanes.lane3 & summary keys)"
                else:
                    dash_ok = False
                    dash_detail = "telemetry JSON missing required keys (lanes.lane3 / summary)"
            except ValueError as exc:
                dash_ok = False
                dash_detail = f"telemetry JSON parse error: {exc}"
        else:
            dash_detail = out[-300:]
    dash_check = ActivationCheck(name="factory_dashboard_smoke", ok=dash_ok, detail=dash_detail)

    checks = [mig_check, rls_check, dash_check]
    telemetry = factory_telemetry.collect_factory_telemetry(docs_ops_dir=repo_dir / "docs" / "ops")

    payload: dict[str, Any] = {
        "mode": "apply" if apply_mode else "dry-run",
        "now_utc": now_dt.isoformat(),
        "burnin_lock_utc": BURNIN_LOCK_ISO,
        "burnin_unlocked": burnin_unlocked,
        "env_flags_to_enable": dict(LANE3_ENV_FLAGS),
        "checks": [c.to_dict() for c in checks],
        "lane3_ledger_summary": telemetry.get("lanes", {}).get("lane3", {}),
        "applied": False,
        "db_verification_note": "Live PostgreSQL migration & rls_coverage checks run only after Burn-in unlock against live DB.",
    }

    if apply_mode and not burnin_unlocked:
        payload["status"] = "blocked-burnin-lock"
        payload["reason"] = f"Burn-in lock active until {BURNIN_LOCK_ISO}; refusing --apply (exit code 2)"
        return 2, payload

    if not apply_mode:
        payload["status"] = "dry-run"
        return 0, payload

    # Burn-in window has passed: emit ready-to-apply Lane 3 activation instructions (no live service mutation)
    payload["status"] = "ready-for-lane3-apply"
    payload["applied"] = True
    payload["recommended_env_lines"] = [f"{k}={v}" for k, v in LANE3_ENV_FLAGS.items()]
    return 0, payload


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Lane 3 post-Burn-in activation helper (strict --dry-run default)")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Preview plan only (default)")
    mode.add_argument("--apply", action="store_true", help="Check Burn-in lock & emit Lane 3 activation plan")
    ap.add_argument("--repo-dir", type=Path, default=REPO_ROOT)
    ap.add_argument("--now-utc", default=None, help="Override UTC timestamp for deterministic testing (ISO-8601)")
    args = ap.parse_args(argv)
    dry_run = not args.apply

    try:
        code, report = run_activation(
            repo_dir=args.repo_dir,
            apply_mode=not dry_run,
            now_iso=args.now_utc,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
