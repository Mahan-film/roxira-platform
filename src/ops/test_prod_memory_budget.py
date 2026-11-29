"""Offline checks for prod data service right-sizing, Valkey split, and Node heap bounds (#1561/#992)."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

from scripts.ci import check_image_licences, compose_policy

ROOT = Path(__file__).resolve().parents[2]
VALKEY8_PIN = "valkey/valkey:8-alpine@sha256:9971099af41c36e887aabdfe22b80c0fe45df949163dfc9cb434febc57cfc3fc"


def _mem_mb(raw: str | int) -> int:
    s = str(raw).strip().lower()
    if s.endswith("g"):
        return int(float(s[:-1]) * 1024)
    if s.endswith("m"):
        return int(float(s[:-1]))
    raise ValueError(f"unexpected memory unit: {raw}")


def _env_map(svc: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    env = svc.get("environment") or {}
    if isinstance(env, dict):
        return {str(k): "" if v is None else str(v) for k, v in env.items()}
    for item in env:
        k, _, v = str(item).partition("=")
        out[k] = v
    return out


def test_prod_postgres_and_pgbouncer_right_sized():
    doc = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    svcs = doc["services"]

    pg = svcs["postgres_prod"]
    assert _mem_mb(pg["mem_limit"]) == 1024
    cmd = " ".join(pg["command"]) if isinstance(pg["command"], list) else str(pg["command"])
    for flag in (
        "shared_buffers=256MB",
        "effective_cache_size=512MB",
        "work_mem=4MB",
        "maintenance_work_mem=64MB",
        "wal_buffers=8MB",
        "max_connections=100",
    ):
        assert flag in cmd, f"missing {flag} on postgres_prod"

    pgb = svcs["pgbouncer_prod"]
    assert _mem_mb(pgb["mem_limit"]) == 128
    pgb_env = _env_map(pgb)
    max_db = int(pgb_env["MAX_DB_CONNECTIONS"])
    reserve = int(pgb_env["RESERVE_POOL_SIZE"])
    pool = int(pgb_env["DEFAULT_POOL_SIZE"])
    assert pool <= max_db and (max_db + reserve) < 100


def test_valkey_persistence_and_lru_cache_isolation():
    doc = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    svcs = doc["services"]

    rp = svcs["redis_prod"]
    vc = svcs["valkey_cache"]
    assert rp["image"] == VALKEY8_PIN
    assert vc["image"] == VALKEY8_PIN
    assert _mem_mb(rp["mem_limit"]) + _mem_mb(vc["mem_limit"]) == 256

    rp_cmd = str(rp["command"])
    assert "--appendonly yes" in rp_cmd
    assert "--maxmemory 144mb" in rp_cmd
    assert "--maxmemory-policy noeviction" in rp_cmd

    vc_cmd = str(vc["command"])
    assert "--appendonly no" in vc_cmd
    assert "--maxmemory 48mb" in vc_cmd
    assert "--maxmemory-policy allkeys-lru" in vc_cmd

    app_env = _env_map(svcs["enterprise_app"])
    assert app_env["REDIS_CACHE_HOST"] == "valkey_cache"
    be_env = _env_map(svcs["roxira_enterprise_backend"])
    assert be_env["REDIS_HOST"] == "redis_prod"
    assert "REDIS_CACHE_HOST" not in be_env


def test_every_node_container_sets_heap_under_mem_limit():
    targets = [
        ("docker-compose.prod.yml", "roxira_enterprise_backend"),
        ("docker-compose.prod.yml", "roxira_enterprise_frontend"),
        ("docker-compose.modern-stack.yml", "twenty_crm"),
        ("services/analytics/docker-compose.analytics.yml", "umami"),
    ]
    for rel, name in targets:
        doc = yaml.safe_load((ROOT / rel).read_text(encoding="utf-8"))
        svc = doc["services"][name]
        limit_mb = _mem_mb(svc["mem_limit"])
        node_opts = _env_map(svc).get("NODE_OPTIONS", "")
        m = re.search(r"--max-old-space-size=(\d+)", node_opts)
        assert m is not None, f"{rel}:{name} missing NODE_OPTIONS=--max-old-space-size"
        assert int(m.group(1)) < limit_mb


def test_all_compose_files_pass_policy_and_zero_excluded_licence_files():
    assert check_image_licences.EXCLUDED_PENDING_MIGRATION == set()
    assert check_image_licences.scan_repo(ROOT) == []
    for rel in (
        "docker-compose.prod.yml",
        "docker-compose.modern-stack.yml",
        "services/analytics/docker-compose.analytics.yml",
        "services/mail/docker-compose.mail.yml",
    ):
        doc = yaml.safe_load((ROOT / rel).read_text(encoding="utf-8"))
        findings = [
            f for f in compose_policy.check(doc) if f != "docker-socket-proxy: Docker socket mounts are prohibited"
        ]
        assert findings == [], f"policy findings in {rel}: {findings}"
