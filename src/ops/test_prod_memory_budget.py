"""Offline checks for prod core memory budget and Node heap bounds (#1561 Part a)."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

from scripts.ci import compose_policy

ROOT = Path(__file__).resolve().parents[2]
MAX_CORE_MEM_MB = 6656  # 6.5 GiB ceiling on the 7.5 GiB host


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


def test_prod_core_memory_sum_under_6_5_gib():
    doc = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    svcs = doc["services"]
    total_mb = sum(_mem_mb(svc["mem_limit"]) for svc in svcs.values() if "mem_limit" in svc)
    assert total_mb <= MAX_CORE_MEM_MB, f"core mem_limit sum {total_mb} MiB exceeds {MAX_CORE_MEM_MB} MiB (6.5 GiB)"
    # Part (a) keeps Redis 7 intact (Valkey engine swap and Postgres wal_buffers split into follow-up PRs).
    assert "valkey_cache" not in svcs
    assert "redis:" in str(svcs["redis_prod"]["image"])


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


def test_all_compose_files_pass_policy():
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
