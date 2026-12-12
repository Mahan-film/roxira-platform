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


def test_restore_sql_and_tar_gz_avoid_shell_and_use_env_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    mod = _load_restore_module()
    monkeypatch.setenv("ROXIRA_PG_USER", "custom_pg_user")
    monkeypatch.setenv("ROXIRA_PG_DB", "custom_pg_db")

    backup_src = tmp_path / "opt_roxira_backups"
    backup_src.mkdir()
    sql_archive = backup_src / "plain-2026-12-10.sql"
    sql_archive.write_text("SELECT 1;\n", encoding="utf-8")
    qdrant_tar = backup_src / "laws_collection-2026-12-10.tar.gz"
    qdrant_tar.write_bytes(b"tar-gz-bytes")

    calls: list[list[str]] = []
    summary = mod.restore_from_backups(
        backup_src=backup_src,
        hot_dir=tmp_path / "hot",
        cold_dir=tmp_path / "cold",
        runner=lambda cmd: calls.append(cmd) or 0,
    )

    assert len(calls) == 2
    assert calls[0][:4] == ["docker", "exec", "-i", mod.DEFAULT_PG_CONTAINER]
    assert "bash" not in calls[0]
    assert "psql" in calls[0]
    assert "custom_pg_user" in calls[0]
    assert "custom_pg_db" in calls[0]
    assert calls[1][0] == "curl"
    assert str(qdrant_tar.resolve()) in calls[1][-1]
    assert summary["cold_qdrant"] == str(tmp_path / "cold" / "snapshots" / qdrant_tar.name)


def test_restore_verify_only_stages_cold_without_invoking_runner(tmp_path: Path):
    mod = _load_restore_module()
    backup_src = tmp_path / "opt_roxira_backups"
    backup_src.mkdir()
    sql_gz = backup_src / "enterprise-2026-12-10.sql.gz"
    sql_gz.write_bytes(b"gz-payload")
    Path(f"{sql_gz}.sha256").write_text(
        f"{hashlib.sha256(b'gz-payload').hexdigest()}  {sql_gz.name}\n",
        encoding="utf-8",
    )
    tar_snap = backup_src / "laws-2026-12-10.tar.gz"
    tar_snap.write_bytes(b"qd-payload")

    calls: list[list[str]] = []
    summary = mod.restore_from_backups(
        backup_src=backup_src,
        hot_dir=tmp_path / "hot",
        cold_dir=tmp_path / "cold",
        verify_only=True,
        runner=lambda cmd: calls.append(cmd) or 0,
    )

    assert calls == []
    assert (tmp_path / "cold" / "snapshots" / sql_gz.name).is_file()
    assert (tmp_path / "cold" / "snapshots" / tar_snap.name).is_file()
    assert summary["cold_postgres"] is not None
    assert summary["cold_qdrant"] is not None


def test_restore_fails_closed_on_empty_sha256_and_unsafe_filenames(tmp_path: Path):
    mod = _load_restore_module()
    backup_src = tmp_path / "opt_roxira_backups"
    backup_src.mkdir()
    pg_archive = backup_src / "good.dump"
    pg_archive.write_bytes(b"dump-bytes")
    Path(f"{pg_archive}.sha256").write_text("   \n", encoding="utf-8")

    with pytest.raises(ValueError, match="Empty or malformed .sha256"):
        mod.restore_from_backups(
            backup_src=backup_src,
            hot_dir=tmp_path / "hot",
            cold_dir=tmp_path / "cold",
            runner=lambda _cmd: 0,
        )

    evil = backup_src / "evil;rm -rf.sql.gz"
    evil.write_bytes(b"bad")
    with pytest.raises(ValueError, match="Unsafe archive filename"):
        mod.build_postgres_restore_cmd(evil)
    with pytest.raises(ValueError, match="Unsafe archive filename"):
        mod.build_qdrant_restore_cmd(evil)


def test_default_postgres_runner_streams_gz_without_shell(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import gzip
    import io

    mod = _load_restore_module()
    gz_file = tmp_path / "stream.sql.gz"
    with gzip.open(gz_file, "wb") as gz:
        gz.write(b"CREATE TABLE t(id int);\n")

    recorded: dict[str, object] = {}

    class FakeProc:
        def __init__(self, cmd, stdin=None):
            recorded["cmd"] = cmd
            recorded["stdin_arg"] = stdin
            self._buf = bytearray()

            class _Sink(io.RawIOBase):
                def writable(self_inner):
                    return True

                def write(self_inner, b):
                    self._buf.extend(b)
                    return len(b)

            self.stdin = _Sink()

        def wait(self):
            recorded["written"] = bytes(self._buf)
            return 0

    monkeypatch.setattr(mod.subprocess, "Popen", FakeProc)
    cmd = mod.build_postgres_restore_cmd(gz_file, pg_user="u1", pg_db="db1")
    rc = mod._run_postgres_restore(cmd, gz_file, runner=mod._default_runner)

    assert rc == 0
    assert recorded["cmd"] == [
        "docker",
        "exec",
        "-i",
        mod.DEFAULT_PG_CONTAINER,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "u1",
        "-d",
        "db1",
    ]
    assert recorded["written"] == b"CREATE TABLE t(id int);\n"
