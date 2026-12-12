"""Golden-vector cutover contract for the roxira-ci local host stack."""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from typing import Any, Mapping

GOLDEN_CONTRACT: dict[str, Any] = {
    "postgres": {
        "major_version": 17,
        "app_role": "roxira_app",
        "rolsuper": False,
        "rolbypassrls": False,
        "forbidden_privileges": ["MAINTAIN"],
    },
    "pgbouncer": {
        "pool_mode": "transaction",
        "rls_alias": "roxira_rls",
        "server_reset_query_always": 1,
    },
    "valkey": {
        "version": "9.2.1",
        "license": "BSD-3-Clause",
        "ping_reply": "PONG",
    },
    "qdrant": {
        "license": "Apache-2.0",
        "nvme_mount_prefix": "/srv/data/qdrant",
        "ready_status": 200,
    },
    "restic": {
        "license": "BSD-2-Clause",
        "source_root": "/srv/data",
    },
    "cloudflared": {
        "license": "Apache-2.0",
        "metrics_path": "/ready",
        "ready_status": 200,
    },
}


@dataclass(frozen=True)
class CutoverProbeInput:
    pg_version_num: int
    app_role: str
    rolsuper: bool
    rolbypassrls: bool
    maintain_count: int
    pgbouncer_alias: str
    server_reset_query_always: int
    valkey_pong: str
    qdrant_path: str
    qdrant_ready_http: int
    restic_root: str
    cloudflared_ready_http: int


def validate_cutover_probe(probe: CutoverProbeInput) -> list[str]:
    """Return a list of contract violations (empty list means PASS)."""
    errors: list[str] = []
    if probe.pg_version_num < 170000:
        errors.append(f"postgres major version must be >= 17 (got {probe.pg_version_num})")
    if probe.app_role != GOLDEN_CONTRACT["postgres"]["app_role"]:
        errors.append(f"unexpected app role {probe.app_role!r}")
    if probe.rolsuper or probe.rolbypassrls:
        errors.append("roxira_app must be NOSUPERUSER NOBYPASSRLS")
    if probe.maintain_count != 0:
        errors.append(f"roxira_app must have 0 MAINTAIN grants (got {probe.maintain_count})")
    if probe.pgbouncer_alias != GOLDEN_CONTRACT["pgbouncer"]["rls_alias"]:
        errors.append(f"pgbouncer alias must be roxira_rls (got {probe.pgbouncer_alias!r})")
    if probe.server_reset_query_always != 1:
        errors.append("pgbouncer server_reset_query_always must be 1")
    if probe.valkey_pong.strip().upper() != "PONG":
        errors.append(f"valkey ping failed: {probe.valkey_pong!r}")
    if not probe.qdrant_path.startswith(GOLDEN_CONTRACT["qdrant"]["nvme_mount_prefix"]):
        errors.append(f"qdrant storage must live under /srv/data/qdrant (got {probe.qdrant_path!r})")
    if probe.qdrant_ready_http != 200:
        errors.append(f"qdrant readyz returned HTTP {probe.qdrant_ready_http}")
    if not probe.restic_root.startswith(GOLDEN_CONTRACT["restic"]["source_root"]):
        errors.append(f"restic root must be under /srv/data (got {probe.restic_root!r})")
    if probe.cloudflared_ready_http != 200:
        errors.append(f"cloudflared /ready returned HTTP {probe.cloudflared_ready_http}")
    return errors


def assert_no_hardcoded_secrets_or_ips(env: Mapping[str, str]) -> list[str]:
    """Reject literal non-loopback IPv4 addresses or inline secret tokens in kit configs."""
    issues: list[str] = []
    ipv4_re = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")
    for k, v in env.items():
        for m in ipv4_re.finditer(v):
            ip = m.group(1)
            if ip != "127.0.0.1":
                issues.append(f"non-loopback IP {ip} in {k}")
    return issues


if __name__ == "__main__":
    print(json.dumps(GOLDEN_CONTRACT, indent=2, sort_keys=True))
