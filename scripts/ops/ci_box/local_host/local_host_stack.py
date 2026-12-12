#!/usr/bin/env python3
"""Manage the slimmed local_host Docker Compose stack on the Linux laptop.

Hot database/WAL/vector files stay on NVMe (ROXIRA_HOT_NVME_DIR);
cold snapshots and backup archives stay on HDD (ROXIRA_COLD_HDD_DIR).
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path
from typing import Callable

DEFAULT_HOT_NVME_DIR = "/var/lib/roxira-hot"
DEFAULT_COLD_HDD_DIR = "/srv/data/roxira-host"
DEFAULT_HTTP_PORT = "8080"

HOT_SUBDIRS = ("postgres", "redis", "qdrant")
COLD_SUBDIRS = ("backups", "snapshots", "restore-drill")

Runner = Callable[[list[str], dict[str, str]], int]


def _default_runner(cmd: list[str], env: dict[str, str]) -> int:
    proc = subprocess.run(cmd, env=env, check=False)
    return proc.returncode


def ensure_host_dirs(
    hot_dir: Path,
    cold_dir: Path,
    *,
    dry_run: bool = False,
) -> list[Path]:
    targets = [hot_dir / sub for sub in HOT_SUBDIRS] + [cold_dir / sub for sub in COLD_SUBDIRS]
    if not dry_run:
        for path in targets:
            path.mkdir(parents=True, exist_ok=True)
    return targets


def build_compose_command(
    repo_root: Path,
    action: str,
    *,
    env_file: Path | None = None,
    with_embeddings: bool = False,
) -> list[str]:
    prod_compose = repo_root / "docker-compose.prod.yml"
    override_compose = repo_root / "scripts/ops/ci_box/local_host/docker-compose.local_host.yml"
    cmd = [
        "docker",
        "compose",
        "-f",
        str(prod_compose),
        "-f",
        str(override_compose),
    ]
    if env_file is not None:
        cmd.extend(["--env-file", str(env_file)])
    if with_embeddings:
        cmd.extend(["--profile", "embeddings"])

    if action == "up":
        cmd.extend(["up", "-d", "--remove-orphans"])
    elif action == "down":
        cmd.append("down")
    elif action == "status":
        cmd.append("ps")
    elif action == "config":
        cmd.append("config")
    else:
        raise ValueError(f"Unsupported action: {action}")
    return cmd


def run_stack_action(
    action: str,
    *,
    repo_root: Path,
    hot_dir: Path,
    cold_dir: Path,
    http_port: str = DEFAULT_HTTP_PORT,
    env_file: Path | None = None,
    with_embeddings: bool = False,
    dry_run: bool = False,
    runner: Runner = _default_runner,
) -> int:
    ensure_host_dirs(hot_dir, cold_dir, dry_run=dry_run)
    cmd = build_compose_command(
        repo_root,
        action,
        env_file=env_file,
        with_embeddings=with_embeddings,
    )
    env = dict(os.environ)
    env["ROXIRA_HOT_NVME_DIR"] = str(hot_dir)
    env["ROXIRA_COLD_HDD_DIR"] = str(cold_dir)
    env["ROXIRA_LOCAL_HTTP_PORT"] = str(http_port)

    if dry_run:
        print(f"[dry-run] ROXIRA_HOT_NVME_DIR={hot_dir} ROXIRA_COLD_HDD_DIR={cold_dir}")
        print(f"[dry-run] {' '.join(cmd)}")
        return 0
    return runner(cmd, env)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Roxira local_host Docker Compose helper")
    parser.add_argument("action", choices=["up", "down", "status", "config"])
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[4])
    parser.add_argument("--hot-dir", type=Path, default=Path(os.environ.get("ROXIRA_HOT_NVME_DIR", DEFAULT_HOT_NVME_DIR)))
    parser.add_argument("--cold-dir", type=Path, default=Path(os.environ.get("ROXIRA_COLD_HDD_DIR", DEFAULT_COLD_HDD_DIR)))
    parser.add_argument("--http-port", default=os.environ.get("ROXIRA_LOCAL_HTTP_PORT", DEFAULT_HTTP_PORT))
    parser.add_argument("--env-file", type=Path, default=None)
    parser.add_argument("--with-embeddings", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    return run_stack_action(
        args.action,
        repo_root=args.repo_root,
        hot_dir=args.hot_dir,
        cold_dir=args.cold_dir,
        http_port=args.http_port,
        env_file=args.env_file,
        with_embeddings=args.with_embeddings,
        dry_run=args.dry_run,
    )


if __name__ == "__main__":
    sys.exit(main())
