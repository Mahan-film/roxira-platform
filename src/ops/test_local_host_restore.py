from __future__ import annotations

import hashlib
import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
RESTORE_SCRIPT = REPO_ROOT / "scripts/ops/ci_box/local_host/restore_archives.py"


def _load_restore_module():
    spec = importlib.util.spec_from_file_location("restore_archives", RESTORE_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_restore_selects_latest_verifies_sha256_and_splits_hot_cold(tmp_path: Path):
    mod = _load_restore_module()
    backup_src = tmp_path / "opt_roxira_backups"
    hot_dir = tmp_path / "nvme_hot"
    cold_dir = tmp_path / "srv_data_cold"
    backup_src.mkdir()

    pg_archive = backup_src / "enterprise_2026-12-10.dump"
    pg_bytes = b"PGDMP-fake-dump-content"
    pg_archive.write_bytes(pg_bytes)
    Path(f"{pg_archive}.sha256").write_text(
        f"{hashlib.sha256(pg_bytes).hexdigest()}  {pg_archive.name}\n",
        encoding="utf-8",
    )

    qd_snap = backup_src / "laws_collection-2026-12-10.snapshot"
    qd_bytes = b"qdrant-fake-snapshot"
    qd_snap.write_bytes(qd_bytes)

    calls: list[list[str]] = []

    def fake_runner(cmd: list[str]) -> int:
        calls.append(cmd)
        return 0

    summary = mod.restore_from_backups(
        backup_src=backup_src,
        hot_dir=hot_dir,
        cold_dir=cold_dir,
        dry_run=False,
        runner=fake_runner,
    )

    assert (hot_dir / "postgres").is_dir()
    assert (hot_dir / "qdrant").is_dir()
    assert (cold_dir / "snapshots" / pg_archive.name).is_file()
    assert (cold_dir / "snapshots" / qd_snap.name).is_file()
    assert summary["cold_postgres"] == str(cold_dir / "snapshots" / pg_archive.name)
    assert len(calls) == 2
    assert "pg_restore" in calls[0]
    assert any("snapshots/upload" in part for part in calls[1])


def test_restore_fails_closed_on_sha256_mismatch(tmp_path: Path):
    mod = _load_restore_module()
    backup_src = tmp_path / "opt_roxira_backups"
    backup_src.mkdir()
    pg_archive = backup_src / "bad.dump"
    pg_archive.write_bytes(b"real-bytes")
    Path(f"{pg_archive}.sha256").write_text("0" * 64 + "\n", encoding="utf-8")

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        mod.restore_from_backups(
            backup_src=backup_src,
            hot_dir=tmp_path / "hot",
            cold_dir=tmp_path / "cold",
            runner=lambda _cmd: 0,
        )


def test_restore_dry_run_skips_runner_and_disk_writes(tmp_path: Path):
    mod = _load_restore_module()
    backup_src = tmp_path / "opt_roxira_backups"
    backup_src.mkdir()
    (backup_src / "db.sql.gz").write_bytes(b"gz-bytes")
    calls: list[list[str]] = []

    mod.restore_from_backups(
        backup_src=backup_src,
        hot_dir=tmp_path / "hot",
        cold_dir=tmp_path / "cold",
        dry_run=True,
        runner=lambda cmd: calls.append(cmd) or 0,
    )
    assert calls == []
    assert not (tmp_path / "hot").exists()
    assert not (tmp_path / "cold").exists()
