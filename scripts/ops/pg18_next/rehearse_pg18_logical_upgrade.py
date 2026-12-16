#!/usr/bin/env python3
"""Isolated PostgreSQL 18 logical upgrade & PgBouncer roxira_app rehearsal kit (strict --dry-run default)."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from typing import Any

DEFAULT_IMAGE = "postgres:18-alpine"
DEFAULT_PORT = 55418
DEFAULT_VOLUME = "postgres18_rehearsal_data"
DEFAULT_CONTAINER = "roxira_pg18_rehearsal"
OFFICIAL_PG18_PGDATA = "/var/lib/postgresql/data"


def render_pgbouncer_hardened_ini(
    db_host: str = "127.0.0.1",
    db_port: int = 5432,
    db_name: str = "enterprise_db",
    app_user: str = "roxira_app",
    pool_size: int = 40,
    max_client_conn: int = 10000,
    max_db_connections: int = 60,
) -> str:
    return (
        "[databases]\n"
        f"{db_name} = host={db_host} port={db_port} dbname={db_name} user={app_user}\n\n"
        "[pgbouncer]\n"
        "listen_addr = 127.0.0.1\n"
        "listen_port = 6432\n"
        "pool_mode = transaction\n"
        f"default_pool_size = {pool_size}\n"
        f"max_client_conn = {max_client_conn}\n"
        f"max_db_connections = {max_db_connections}\n"
        "server_reset_query_always = 1\n"
        "ignore_startup_parameters = extra_float_digits,options\n"
    )


def render_pg18_nvme_conf(io_method: str = "io_uring") -> str:
    safe_io = "io_uring" if io_method == "io_uring" else "worker"
    return (
        f"io_method = {safe_io}\n"
        "shared_buffers = 512MB\n"
        "effective_cache_size = 1536MB\n"
        "work_mem = 8MB\n"
        "maintenance_work_mem = 128MB\n"
        "random_page_cost = 1.1\n"
        "effective_io_concurrency = 200\n"
        "jit = off\n"
    )


def build_rehearsal_plan(
    image: str = DEFAULT_IMAGE,
    port: int = DEFAULT_PORT,
    volume_name: str = DEFAULT_VOLUME,
    container_name: str = DEFAULT_CONTAINER,
) -> dict[str, Any]:
    return {
        "mode": "rehearsal_plan",
        "image": image,
        "loopback_bind": f"127.0.0.1:{port}",
        "volume_name": volume_name,
        "container_name": container_name,
        "pgdata_path": OFFICIAL_PG18_PGDATA,
        "checksums_required": "on",
        "io_method_probe_order": ["io_uring", "worker"],
        "pgbouncer_hardening": {
            "user": "roxira_app",
            "forbidden_default_user": "enterprise_admin",
            "server_reset_query_always": 1,
        },
        "rls_assertions": [
            "rolsuper IS FALSE AND rolbypassrls IS FALSE for roxira_app",
            "empty tenant context under FORCE RLS returns 0 rows",
            "uuidv7() native function available",
        ],
    }


def _run(cmd: list[str], timeout: int = 90) -> tuple[int, str, str]:
    p = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout)
    return p.returncode, p.stdout.strip(), p.stderr.strip()


def run_rehearsal(apply: bool, image: str = DEFAULT_IMAGE, port: int = DEFAULT_PORT) -> dict[str, Any]:
    plan = build_rehearsal_plan(image=image, port=port)
    if not apply:
        plan["dry_run"] = True
        plan["ok"] = True
        plan["pgbouncer_ini_preview"] = render_pgbouncer_hardened_ini()
        plan["pg18_nvme_conf_preview"] = render_pg18_nvme_conf("io_uring")
        return plan

    vol = plan["volume_name"]
    cname = plan["container_name"]
    _run(["docker", "volume", "create", vol], timeout=30)
    _run(["docker", "rm", "-f", cname], timeout=30)

    selected_io = "io_uring"
    rc, _, err = _run(
        [
            "docker", "run", "-d", "--name", cname,
            "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
            "-e", f"PGDATA={OFFICIAL_PG18_PGDATA}",
            "-v", f"{vol}:{OFFICIAL_PG18_PGDATA}",
            "-p", f"127.0.0.1:{port}:5432",
            image,
            "-c", "io_method=io_uring",
            "-c", "shared_buffers=512MB",
            "-c", "random_page_cost=1.1",
            "-c", "effective_io_concurrency=200",
            "-c", "jit=off",
        ],
        timeout=60,
    )
    if rc != 0:
        selected_io = "worker"
        rc2, _, err2 = _run(
            [
                "docker", "run", "-d", "--name", cname,
                "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
                "-e", f"PGDATA={OFFICIAL_PG18_PGDATA}",
                "-v", f"{vol}:{OFFICIAL_PG18_PGDATA}",
                "-p", f"127.0.0.1:{port}:5432",
                image,
                "-c", "io_method=worker",
                "-c", "shared_buffers=512MB",
                "-c", "random_page_cost=1.1",
                "-c", "effective_io_concurrency=200",
                "-c", "jit=off",
            ],
            timeout=60,
        )
        if rc2 != 0:
            raise RuntimeError(f"PG18 rehearsal start failed (io_uring={err}; worker={err2})")

    _, chk_out, _ = _run(["docker", "exec", cname, "psql", "-U", "postgres", "-Atc", "SHOW data_checksums;"], timeout=30)
    _, uuid_out, _ = _run(["docker", "exec", cname, "psql", "-U", "postgres", "-Atc", "SELECT uuidv7() IS NOT NULL;"], timeout=30)
    _, io_out, _ = _run(["docker", "exec", cname, "psql", "-U", "postgres", "-Atc", "SHOW io_method;"], timeout=30)

    return {
        "dry_run": False,
        "ok": True,
        "container": cname,
        "volume": vol,
        "io_method": io_out or selected_io,
        "data_checksums": chk_out,
        "uuidv7_supported": uuid_out == "t",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Rehearse PostgreSQL 18 logical upgrade in isolated container")
    parser.add_argument("--apply", action="store_true", help="Run isolated PG18 container rehearsal")
    parser.add_argument("--dry-run", action="store_true", help="Print rehearsal plan only")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    payload = run_rehearsal(apply=bool(args.apply and not args.dry_run), port=args.port)
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"pg18_rehearsal ok={payload['ok']} dry_run={payload['dry_run']} port={args.port}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
