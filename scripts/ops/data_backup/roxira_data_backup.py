#!/usr/bin/env python3
"""Daily PostgreSQL & Qdrant data backup orchestrator (strict --dry-run default)."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_BACKUP_ROOT = Path("/srv/data/backups/roxira-data")
DEFAULT_QDRANT_SNAP_ROOT = Path("/srv/data/qdrant-snapshots")
PROTECTED_BOX_DIR = Path("/srv/data/backups/restic-box")
DEFAULT_COLLECTIONS = [
    "iran_laws_v8h",
    "iran_laws_v7b",
    "iran_laws_v6",
    "iran_regulations_v3b",
    "iran_rulings_v1",
    "judiciary_circulars",
    "judicial_precedents",
    "software_factory_code_vectors",
]


def _run_cmd(cmd: list[str], timeout: int = 120) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout)
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


def write_sha256_manifest(target_dir: Path) -> Path:
    entries: list[str] = []
    for p in sorted(target_dir.rglob("*")):
        if p.is_file() and p.name != "SHA256SUMS":
            digest = hashlib.sha256(p.read_bytes()).hexdigest()
            entries.append(f"{digest}  {p.relative_to(target_dir)}")
    manifest_path = target_dir / "SHA256SUMS"
    manifest_path.write_text("\n".join(entries) + ("\n" if entries else ""), encoding="utf-8")
    return manifest_path


def prune_stale_staging_dirs(root_dir: Path, keep_days: int = 14, now_utc: datetime | None = None) -> list[str]:
    if not root_dir.exists():
        return []
    ref = now_utc or datetime.now(timezone.utc)
    removed: list[str] = []
    for child in sorted(root_dir.iterdir()):
        if not child.is_dir():
            continue
        if child.resolve() == PROTECTED_BOX_DIR.resolve():
            continue
        age_days = (ref.timestamp() - child.stat().st_mtime) / 86400.0
        if age_days > keep_days:
            for sub in sorted(child.rglob("*"), reverse=True):
                if sub.is_file() or sub.is_symlink():
                    sub.unlink()
                elif sub.is_dir():
                    sub.rmdir()
            child.rmdir()
            removed.append(str(child))
    return removed


def build_plan(
    stamp_date: str,
    backup_root: Path = DEFAULT_BACKUP_ROOT,
    qdrant_root: Path = DEFAULT_QDRANT_SNAP_ROOT,
    collections: list[str] | None = None,
    keep_days: int = 14,
) -> dict[str, Any]:
    cols = collections or list(DEFAULT_COLLECTIONS)
    run_dir = backup_root / stamp_date
    qdrant_dir = qdrant_root / stamp_date
    return {
        "mode": "plan",
        "stamp_date": stamp_date,
        "backup_dir": str(run_dir),
        "qdrant_snapshot_dir": str(qdrant_dir),
        "protected_path": str(PROTECTED_BOX_DIR),
        "min_pg_restore_toc_items": 101,
        "qdrant_collections": cols,
        "retention_days": keep_days,
        "restic_tag": "data",
    }


def execute_backup(
    apply: bool,
    stamp_date: str | None = None,
    backup_root: Path = DEFAULT_BACKUP_ROOT,
    qdrant_root: Path = DEFAULT_QDRANT_SNAP_ROOT,
    collections: list[str] | None = None,
    keep_days: int = 14,
) -> dict[str, Any]:
    day = stamp_date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    plan = build_plan(
        stamp_date=day,
        backup_root=backup_root,
        qdrant_root=qdrant_root,
        collections=collections,
        keep_days=keep_days,
    )
    if not apply:
        plan["dry_run"] = True
        plan["ok"] = True
        return plan

    pg_container = os.environ.get("ROXIRA_PG_CONTAINER", "roxira_postgres_prod")
    pg_user = os.environ.get("ROXIRA_PG_USER", "enterprise_admin")
    pg_db = os.environ.get("ROXIRA_PG_DB", "enterprise_db")
    qdrant_url = os.environ.get("ROXIRA_QDRANT_URL", "http://127.0.0.1:6333")
    restic_repo = os.environ.get("RESTIC_REPOSITORY", "")

    run_dir = Path(plan["backup_dir"])
    qdrant_dir = Path(plan["qdrant_snapshot_dir"])
    run_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(run_dir, 0o700)
    qdrant_dir.mkdir(parents=True, exist_ok=True)

    globals_sql = run_dir / "globals.sql"
    dump_file = run_dir / "enterprise_db.dump"

    rc, out, err = _run_cmd(
        ["docker", "exec", pg_container, "pg_dumpall", "-U", pg_user, "--globals-only"], timeout=120
    )
    if rc != 0:
        raise RuntimeError(f"pg_dumpall failed (rc={rc}): {err or out}")
    globals_sql.write_text(out, encoding="utf-8")

    with dump_file.open("wb") as fh:
        proc = subprocess.run(
            ["docker", "exec", pg_container, "pg_dump", "-U", pg_user, "-d", pg_db, "-Fc"],
            stdout=fh, stderr=subprocess.PIPE, timeout=180,
        )
    if proc.returncode != 0:
        raise RuntimeError(f"pg_dump failed (rc={proc.returncode}): {proc.stderr.decode(errors='replace')}")

    rc, toc_out, toc_err = _run_cmd(["pg_restore", "--list", str(dump_file)], timeout=60)
    if rc != 0:
        rc, toc_out, toc_err = _run_cmd(
            ["docker", "exec", "-i", pg_container, "pg_restore", "--list"], timeout=60
        )
    toc_lines = [ln for ln in toc_out.splitlines() if ln.strip() and not ln.strip().startswith(";")]
    if rc != 0 or len(toc_lines) <= 100:
        raise RuntimeError(f"pg_restore --list validation failed (items={len(toc_lines)}): {toc_err}")

    snap_results: list[dict[str, Any]] = []
    for col in plan["qdrant_collections"]:
        snap_cmd = [
            "curl", "-fsS", "--noproxy", "*", "-X", "POST",
            f"{qdrant_url}/collections/{col}/snapshots",
        ]
        s_rc, s_out, s_err = _run_cmd(snap_cmd, timeout=60)
        snap_results.append({"collection": col, "ok": s_rc == 0, "detail": (s_out if s_rc == 0 else s_err)[:160]})

    manifest_path = write_sha256_manifest(run_dir)
    pruned = prune_stale_staging_dirs(backup_root, keep_days=keep_days)

    restic_status = "skipped_no_repo"
    if restic_repo:
        r_rc, _, r_err = _run_cmd(["restic", "backup", "--tag", "data", str(run_dir)], timeout=300)
        if r_rc != 0:
            raise RuntimeError(f"restic backup failed (rc={r_rc}): {r_err}")
        restic_status = "ok"

    return {
        "dry_run": False,
        "ok": True,
        "stamp_date": day,
        "backup_dir": str(run_dir),
        "toc_items": len(toc_lines),
        "sha256_manifest": str(manifest_path),
        "qdrant_snapshots": snap_results,
        "pruned_dirs": pruned,
        "restic": restic_status,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Roxira daily data backup runner")
    parser.add_argument("--apply", action="store_true", help="Execute live backup (default is dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Print plan without mutating disk")
    parser.add_argument("--date", default=None, help="UTC date stamp YYYY-MM-DD")
    parser.add_argument("--json", action="store_true", help="Output JSON")
    args = parser.parse_args(argv)

    apply_flag = bool(args.apply and not args.dry_run)
    payload = execute_backup(apply=apply_flag, stamp_date=args.date)
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"data_backup ok={payload['ok']} dry_run={payload['dry_run']} dir={payload['backup_dir']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
