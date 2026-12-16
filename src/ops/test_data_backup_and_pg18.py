"""Offline unit tests for daily data backup & PostgreSQL 18 rehearsal kits."""

from __future__ import annotations

import importlib.util
import os
import time
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_module(mod_name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(mod_name, REPO_ROOT / rel_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_data_backup_dry_run_and_manifest(tmp_path: Path):
    mod = _load_module("roxira_data_backup_test", "scripts/ops/data_backup/roxira_data_backup.py")
    plan = mod.execute_backup(
        apply=False,
        stamp_date="2026-12-16",
        backup_root=tmp_path / "backups",
        qdrant_root=tmp_path / "qdrant",
    )
    assert plan["dry_run"] is True
    assert plan["ok"] is True
    assert plan["restic_tag"] == "data"
    assert "iran_laws_v8h" in plan["qdrant_collections"]

    run_dir = tmp_path / "sample_run"
    run_dir.mkdir(parents=True)
    (run_dir / "globals.sql").write_text("-- globals\n", encoding="utf-8")
    manifest = mod.write_sha256_manifest(run_dir)
    assert manifest.exists()
    assert "globals.sql" in manifest.read_text(encoding="utf-8")


def test_prune_stale_staging_skips_protected_box_dir(tmp_path: Path):
    mod = _load_module("roxira_data_backup_prune_test", "scripts/ops/data_backup/roxira_data_backup.py")
    root = tmp_path / "backups"
    old_dir = root / "2026-10-01"
    old_dir.mkdir(parents=True)
    (old_dir / "enterprise_db.dump").write_text("x", encoding="utf-8")
    thirty_days_ago = time.time() - (30 * 86400)
    os.utime(old_dir, (thirty_days_ago, thirty_days_ago))

    fresh_dir = root / "2026-12-15"
    fresh_dir.mkdir(parents=True)

    pruned = mod.prune_stale_staging_dirs(root, keep_days=14, now_utc=datetime.now(timezone.utc))
    assert str(old_dir) in pruned
    assert not old_dir.exists()
    assert fresh_dir.exists()


def test_pg18_rehearsal_plan_and_hardened_templates():
    mod = _load_module("roxira_pg18_rehearsal_test", "scripts/ops/pg18_next/rehearse_pg18_logical_upgrade.py")
    plan = mod.run_rehearsal(apply=False, port=55418)
    assert plan["dry_run"] is True
    assert plan["ok"] is True
    assert plan["loopback_bind"] == "127.0.0.1:55418"
    assert plan["pgbouncer_hardening"]["user"] == "roxira_app"
    assert plan["pgbouncer_hardening"]["server_reset_query_always"] == 1

    ini_txt = mod.render_pgbouncer_hardened_ini()
    assert "user=roxira_app" in ini_txt
    assert "server_reset_query_always = 1" in ini_txt
    assert "enterprise_admin" not in ini_txt

    nvme_txt = mod.render_pg18_nvme_conf("io_uring")
    assert "io_method = io_uring" in nvme_txt
    assert "random_page_cost = 1.1" in nvme_txt
    assert "jit = off" in nvme_txt
