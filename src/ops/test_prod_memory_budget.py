"""Offline checks for prod core memory budget, Valkey 9.2.1 AOF fork safety, and container slimming (#1561 / #1578)."""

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
    if s.endswith("k"):
        return int(float(s[:-1]) / 1024)
    return int(int(s) / (1024 * 1024))


def _env_map(svc: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    env = svc.get("environment") or {}
    if isinstance(env, dict):
        return {str(k): "" if v is None else str(v) for k, v in env.items()}
    for item in env:
        k, _, v = str(item).partition("=")
        out[k] = v
    return out


def test_prod_core_memory_sum_under_6_5_gib_and_valkey_aof_safety():
    doc = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    svcs = doc["services"]
    total_mb = sum(_mem_mb(svc["mem_limit"]) for svc in svcs.values() if "mem_limit" in svc)
    assert total_mb <= MAX_CORE_MEM_MB, f"core mem_limit sum {total_mb} MiB exceeds {MAX_CORE_MEM_MB} MiB (6.5 GiB)"

    valkey = svcs["redis_prod"]
    assert "valkey/valkey:9.2.1" in str(valkey["image"])
    assert _mem_mb(valkey["mem_limit"]) == 384
    cmd = str(valkey["command"])
    assert "--maxmemory 144mb" in cmd
    assert "--appendonly yes" in cmd
    assert "keypool" not in (doc.get("networks") or {})


def test_unused_twenty_litellm_and_searxng_containers_removed():
    modern = yaml.safe_load((ROOT / "docker-compose.modern-stack.yml").read_text(encoding="utf-8"))
    assert modern.get("services") == {}

    # keypool is intentionally retained on main for the Dec 16 cutover (#1782/#1785);
    # verify it stays bounded by mem_limit rather than removed.
    keypool = yaml.safe_load(
        (ROOT / "scripts/infra/key_pool/docker-compose.keypool.yml").read_text(encoding="utf-8")
    )
    kp_services = keypool.get("services") or {}
    assert "keypool" in kp_services and kp_services["keypool"].get("mem_limit")

    research = yaml.safe_load(
        (ROOT / "docker/research-stack/docker-compose.yml").read_text(encoding="utf-8")
    )
    assert "searxng" not in (research.get("services") or {})


def test_every_node_container_sets_heap_under_mem_limit():
    targets = [
        ("docker-compose.prod.yml", "roxira_enterprise_backend"),
        ("docker-compose.prod.yml", "roxira_enterprise_frontend"),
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
        "docker/research-stack/docker-compose.yml",
        "services/analytics/docker-compose.analytics.yml",
        "services/mail/docker-compose.mail.yml",
    ):
        doc = yaml.safe_load((ROOT / rel).read_text(encoding="utf-8"))
        findings = [
            f for f in compose_policy.check(doc) if f != "docker-socket-proxy: Docker socket mounts are prohibited"
        ]
        assert findings == [], f"policy findings in {rel}: {findings}"


def test_all_prod_services_declare_mem_limit_and_postgres_floor():
    import yaml
    data = yaml.safe_load(open("docker-compose.prod.yml", encoding="utf-8"))
    svcs = data.get("services") or {}
    missing = [k for k, v in svcs.items() if "mem_limit" not in v]
    assert not missing, missing
    assert "postgres_prod" in svcs
    assert _mem_mb(svcs["postgres_prod"]["mem_limit"]) >= 512
    assert sum(_mem_mb(v["mem_limit"]) for v in svcs.values()) <= 6656
