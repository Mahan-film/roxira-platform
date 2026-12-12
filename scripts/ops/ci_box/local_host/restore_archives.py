#!/usr/bin/env python3
"""Restore Postgres and Qdrant archives from /opt/roxira_backups onto local_host.

Hot DB/WAL/Qdrant targets live on NVMe (ROXIRA_HOT_NVME_DIR=/var/lib/roxira-hot);
cold snapshots, backup copies, and restore-drill staging live on HDD
(ROXIRA_COLD_HDD_DIR=/srv/data/roxira-host).
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

DEFAULT_BACKUP_SRC = "/opt/roxira_backups"
DEFAULT_HOT_NVME_DIR = "/var/lib/roxira-hot"
DEFAULT_COLD_HDD_DIR = "/srv/data/roxira-host"
DEFAULT_PG_CONTAINER = "roxira_postgres_prod"
DEFAULT_QDRANT_URL = "http://127.0.0.1:6333"
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")

PG_SUFFIXES = (".sql.gz", ".dump", ".sql")
QDRANT_SUFFIXES = (".snapshot", ".tar.gz")

Runner = Callable[[list[str]], int]


def _default_runner(cmd: list[str]) -> int:
    return subprocess.run(cmd, check=False).returncode


def _run_postgres_restore(cmd: list[str], archive: Path, *, runner: Runner) -> int:
    if runner is not _default_runner:
        return runner(cmd)
    if archive.name.endswith(".gz"):
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
        if proc.stdin is None:
            raise RuntimeError("Failed to open stdin pipe for Postgres restore process")
        try:
            with gzip.open(archive, "rb") as gz:
                shutil.copyfileobj(gz, proc.stdin, length=65536)
        finally:
            proc.stdin.close()
        return proc.wait()
    with archive.open("rb") as fh:
        return subprocess.run(cmd, stdin=fh, check=False).returncode


def _validate_archive_path(path: Path, *, root: Path | None = None) -> Path:
    if not path.name or path.name in (".", "..") or not SAFE_NAME_RE.fullmatch(path.name):
        raise ValueError(f"Unsafe archive filename: {path.name!r}")
    if ".." in path.parts:
        raise ValueError(f"Path traversal not allowed in archive path: {path}")
    resolved = path.resolve()
    if root is not None:
        resolved_root = root.resolve()
        if not resolved.is_relative_to(resolved_root):
            raise ValueError(f"Archive path escapes backup root {resolved_root}: {resolved}")
    return resolved


def resolve_pg_credentials(pg_user: str | None = None, pg_db: str | None = None) -> tuple[str, str]:
    user = (
        pg_user
        or os.environ.get("ROXIRA_PG_USER")
        or os.environ.get("POSTGRES_USER")
        or "enterprise_admin"
    ).strip()
    db = (
        pg_db
        or os.environ.get("ROXIRA_PG_DB")
        or os.environ.get("POSTGRES_DB")
        or "enterprise_db"
    ).strip()
    if not user or not SAFE_NAME_RE.fullmatch(user):
        raise ValueError(f"Invalid Postgres user: {user!r}")
    if not db or not SAFE_NAME_RE.fullmatch(db):
        raise ValueError(f"Invalid Postgres database: {db!r}")
    return user, db


@dataclass(frozen=True)
class ArchiveSelection:
    postgres_archive: Path | None
    qdrant_snapshot: Path | None


def find_latest_file(root: Path, suffixes: tuple[str, ...]) -> Path | None:
    if not root.exists():
        return None
    candidates: list[Path] = []
    for path in root.rglob("*"):
        if path.is_file() and any(path.name.endswith(sfx) for sfx in suffixes):
            candidates.append(path)
    if not candidates:
        return None
    candidates.sort(key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
    return candidates[0]


def select_archives(backup_src: Path) -> ArchiveSelection:
    return ArchiveSelection(
        postgres_archive=find_latest_file(backup_src, PG_SUFFIXES),
        qdrant_snapshot=find_latest_file(backup_src, QDRANT_SUFFIXES),
    )


def verify_sha256_if_present(archive: Path) -> bool:
    sidecar = Path(f"{archive}.sha256")
    if not sidecar.exists():
        return True
    parts = sidecar.read_text(encoding="utf-8").strip().split()
    if not parts:
        raise ValueError(f"Empty or malformed .sha256 sidecar for {archive.name}")
    expected = parts[0].lower()
    if not SHA256_HEX_RE.fullmatch(expected):
        raise ValueError(f"Malformed SHA-256 digest in sidecar for {archive.name}: {expected!r}")
    digest = hashlib.sha256()
    with archive.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    actual = digest.hexdigest().lower()
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch for {archive.name}: expected {expected}, got {actual}")
    return True


def stage_cold_snapshot(archive: Path, cold_dir: Path, *, dry_run: bool = False) -> Path:
    _validate_archive_path(archive)
    dest_dir = cold_dir / "snapshots"
    dest = dest_dir / archive.name
    if not dry_run:
        dest_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(archive, dest)
    return dest


def build_postgres_restore_cmd(
    archive: Path,
    *,
    container: str = DEFAULT_PG_CONTAINER,
    pg_user: str | None = None,
    pg_db: str | None = None,
) -> list[str]:
    _validate_archive_path(archive)
    if not SAFE_NAME_RE.fullmatch(container):
        raise ValueError(f"Invalid Postgres container name: {container!r}")
    user, db = resolve_pg_credentials(pg_user, pg_db)
    if archive.name.endswith(".dump"):
        return [
            "docker",
            "exec",
            "-i",
            container,
            "pg_restore",
            "-U",
            user,
            "-d",
            db,
            "--clean",
            "--if-exists",
        ]
    return [
        "docker",
        "exec",
        "-i",
        container,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        user,
        "-d",
        db,
    ]


def build_qdrant_restore_cmd(
    snapshot: Path,
    *,
    collection: str = "laws_collection",
    qdrant_url: str = DEFAULT_QDRANT_URL,
    backup_root: Path | None = None,
) -> list[str]:
    resolved_snapshot = _validate_archive_path(snapshot, root=backup_root)
    if not SAFE_NAME_RE.fullmatch(collection):
        raise ValueError(f"Invalid Qdrant collection name: {collection!r}")
    return [
        "curl",
        "-fsS",
        "--noproxy",
        "*",
        "-X",
        "POST",
        f"{qdrant_url.rstrip('/')}/collections/{collection}/snapshots/upload",
        "-F",
        f"snapshot=@{resolved_snapshot}",
    ]


def restore_from_backups(
    *,
    backup_src: Path,
    hot_dir: Path,
    cold_dir: Path,
    pg_container: str = DEFAULT_PG_CONTAINER,
    pg_user: str | None = None,
    pg_db: str | None = None,
    qdrant_url: str = DEFAULT_QDRANT_URL,
    qdrant_collection: str = "laws_collection",
    verify_only: bool = False,
    dry_run: bool = False,
    runner: Runner = _default_runner,
) -> dict[str, str | None]:
    selection = select_archives(backup_src)
    if selection.postgres_archive is None and selection.qdrant_snapshot is None:
        raise FileNotFoundError(f"No Postgres or Qdrant archives found under {backup_src}")

    if not dry_run:
        (hot_dir / "postgres").mkdir(parents=True, exist_ok=True)
        (hot_dir / "qdrant").mkdir(parents=True, exist_ok=True)
        (cold_dir / "snapshots").mkdir(parents=True, exist_ok=True)

    result: dict[str, str | None] = {
        "postgres_archive": str(selection.postgres_archive) if selection.postgres_archive else None,
        "qdrant_snapshot": str(selection.qdrant_snapshot) if selection.qdrant_snapshot else None,
        "cold_postgres": None,
        "cold_qdrant": None,
    }

    if selection.postgres_archive is not None:
        pg_archive = _validate_archive_path(selection.postgres_archive, root=backup_src)
        verify_sha256_if_present(pg_archive)
        cold_pg = stage_cold_snapshot(pg_archive, cold_dir, dry_run=dry_run)
        result["cold_postgres"] = str(cold_pg)
        if not verify_only:
            cmd = build_postgres_restore_cmd(
                pg_archive,
                container=pg_container,
                pg_user=pg_user,
                pg_db=pg_db,
            )
            if not dry_run:
                rc = _run_postgres_restore(cmd, pg_archive, runner=runner)
                if rc != 0:
                    raise RuntimeError(f"Postgres restore failed with exit code {rc}")

    if selection.qdrant_snapshot is not None:
        qd_snapshot = _validate_archive_path(selection.qdrant_snapshot, root=backup_src)
        verify_sha256_if_present(qd_snapshot)
        cold_qd = stage_cold_snapshot(qd_snapshot, cold_dir, dry_run=dry_run)
        result["cold_qdrant"] = str(cold_qd)
        if not verify_only:
            cmd = build_qdrant_restore_cmd(
                qd_snapshot,
                collection=qdrant_collection,
                qdrant_url=qdrant_url,
                backup_root=backup_src,
            )
            if not dry_run:
                rc = runner(cmd)
                if rc != 0:
                    raise RuntimeError(f"Qdrant restore failed with exit code {rc}")

    return result


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Restore Postgres/Qdrant archives for local_host")
    parser.add_argument("--backup-src", type=Path, default=Path(os.environ.get("ROXIRA_BACKUP_SRC", DEFAULT_BACKUP_SRC)))
    parser.add_argument("--hot-dir", type=Path, default=Path(os.environ.get("ROXIRA_HOT_NVME_DIR", DEFAULT_HOT_NVME_DIR)))
    parser.add_argument("--cold-dir", type=Path, default=Path(os.environ.get("ROXIRA_COLD_HDD_DIR", DEFAULT_COLD_HDD_DIR)))
    parser.add_argument("--pg-container", default=DEFAULT_PG_CONTAINER)
    parser.add_argument("--pg-user", default=None)
    parser.add_argument("--pg-db", default=None)
    parser.add_argument("--qdrant-url", default=DEFAULT_QDRANT_URL)
    parser.add_argument("--qdrant-collection", default="laws_collection")
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    summary = restore_from_backups(
        backup_src=args.backup_src,
        hot_dir=args.hot_dir,
        cold_dir=args.cold_dir,
        pg_container=args.pg_container,
        pg_user=args.pg_user,
        pg_db=args.pg_db,
        qdrant_url=args.qdrant_url,
        qdrant_collection=args.qdrant_collection,
        verify_only=args.verify_only,
        dry_run=args.dry_run,
    )
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
