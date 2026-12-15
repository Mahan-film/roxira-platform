"""Master 3-lane Burn-in gate verifier and Hour-Zero cutover orchestrator.

Designed to run both on the CI/production host (online) and on a developer
workstation (offline preflight mode) without touching live services.
- Defaults strictly to --dry-run.
- Blocks --apply with exit code 2 before 2026-12-16T14:07:26Z (no bypass flag).
- Does not print or log secret values.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BURN_IN_UNLOCK_UTC = datetime(2026, 12, 16, 14, 7, 26, tzinfo=timezone.utc)

REQUIRED_ARTIFACTS = {
    "lane1_valkey_pack": "scripts/infra/valkey_next/cutover_valkey.py",
    "lane1_valkey_compose": "scripts/infra/valkey_next/docker-compose.valkey.yml",
    "lane1_ledger": "docs/ops/LEDGER_LANE1_OPS.md",
    "lane2_bifrost_cutover": "scripts/infra/gateway_next/cutover_bifrost.py",
    "lane2_bifrost_compose": "scripts/infra/gateway_next/docker-compose.bifrost.yml",
    "lane2_rust_ops_manifest": "crates/roxira-ops/Cargo.toml",
    "lane2_rust_chunker_manifest": "crates/roxira-chunker/Cargo.toml",
    "lane2_ledger": "docs/ops/LEDGER_LANE2_INFRA.md",
    "lane3_durable_module": "output_apps/enterprise_hub/modules/durable_workflows",
    "central_state": "docs/STATE.md",
}


def check_burn_in_lock(now_utc: datetime | None = None) -> tuple[bool, int]:
    """Return (locked, remaining_seconds) relative to BURN_IN_UNLOCK_UTC."""
    current = now_utc or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    delta = int((BURN_IN_UNLOCK_UTC - current).total_seconds())
    return (delta > 0, max(0, delta))


def audit_artifacts(repo_root: Path) -> dict[str, Any]:
    """Verify presence of required cross-lane artifacts in the repository tree."""
    present: dict[str, bool] = {}
    missing: list[str] = []
    for key, rel_path in REQUIRED_ARTIFACTS.items():
        exists = (repo_root / rel_path).exists()
        present[key] = exists
        if not exists:
            missing.append(rel_path)
    return {
        "checked": len(REQUIRED_ARTIFACTS),
        "present": present,
        "missing": missing,
        "ok": len(missing) == 0,
    }


def summarize_ledgers(repo_root: Path) -> dict[str, dict[str, Any]]:
    """Summarize markdown status rows across Lane 1, Lane 2, and Lane 3 ledgers."""
    ledgers = {
        "lane1": repo_root / "docs/ops/LEDGER_LANE1_OPS.md",
        "lane2": repo_root / "docs/ops/LEDGER_LANE2_INFRA.md",
        "lane3": repo_root / "docs/ops/LEDGER_LANE3_FACTORY.md",
    }
    summary: dict[str, dict[str, Any]] = {}
    for lane, path in ledgers.items():
        if not path.exists():
            summary[lane] = {"exists": False, "table_rows": 0}
            continue
        lines = path.read_text(encoding="utf-8").splitlines()
        data_rows = [
            ln
            for ln in lines
            if ln.strip().startswith("|")
            and not ln.strip().startswith("|---")
            and not ln.strip().startswith("| ---")
            and "Track ID" not in ln
            and "Scope" not in ln
        ]
        summary[lane] = {
            "exists": True,
            "path": str(path.relative_to(repo_root)),
            "table_rows": len(data_rows),
        }
    return summary


def build_cutover_report(
    repo_root: Path,
    apply: bool = False,
    mode: str = "ci-host",
    now_utc: datetime | None = None,
) -> tuple[int, dict[str, Any]]:
    """Generate structured 3-lane cutover readiness report."""
    locked, remaining_s = check_burn_in_lock(now_utc)
    artifacts = audit_artifacts(repo_root)
    ledgers = summarize_ledgers(repo_root)

    report: dict[str, Any] = {
        "execution_mode": mode,
        "action": "apply" if apply else "dry-run",
        "burn_in_unlock_utc": BURN_IN_UNLOCK_UTC.isoformat(),
        "burn_in_locked": locked,
        "burn_in_seconds_remaining": remaining_s,
        "artifacts": artifacts,
        "ledgers": ledgers,
        "ordered_cutover_sequence": [
            "Step 1 (Data Layer): Snapshot Redis via restic, start side-by-side Valkey 8 (:6389), verify PING + BullMQ Lua EVAL, then swap prod/modern-stack Redis to pinned Valkey 8.",
            "Step 2 (AI Gateway): Run roxira-ops cutover-check, start maximhq/bifrost:v2.9.1 (:4010), verify /health + canary parity, keep LiteLLM (:4000) warm for rollback.",
            "Step 3 (Durable Workflows & Factory): Apply merged migrations on staging/prod, enable DURABLE_WORKFLOW_SCHEDULER_ENABLED=1, and switch factory batch queue to controlled --apply.",
        ],
    }

    if apply and locked:
        report["status"] = "BLOCKED_BY_BURN_IN"
        return (2, report)
    if not artifacts["ok"]:
        report["status"] = "MISSING_REQUIRED_ARTIFACTS"
        return (1, report)

    report["status"] = "READY_TO_APPLY" if apply else "DRY_RUN_OK"
    return (0, report)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Roxira 3-Lane Post-Burn-in Cutover Orchestrator")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2], help="Repository root path")
    parser.add_argument("--apply", action="store_true", help="Request live cutover (blocked before Burn-in unlock)")
    parser.add_argument(
        "--mode",
        choices=("ci-host", "macbook-offline"),
        default="ci-host",
        help="Execution context (ci-host or macbook-offline)",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output")
    args = parser.parse_args(argv)

    code, report = build_cutover_report(repo_root=args.repo, apply=args.apply, mode=args.mode)
    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"status={report['status']} mode={report['execution_mode']} "
            f"locked={report['burn_in_locked']} remaining_s={report['burn_in_seconds_remaining']} "
            f"artifacts_ok={report['artifacts']['ok']}"
        )
    return code


if __name__ == "__main__":
    sys.exit(main())
