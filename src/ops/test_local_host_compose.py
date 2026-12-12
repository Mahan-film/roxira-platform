from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
COMPOSE_OVERRIDE = REPO_ROOT / "scripts/ops/ci_box/local_host/docker-compose.local_host.yml"
STACK_SCRIPT = REPO_ROOT / "scripts/ops/ci_box/local_host/local_host_stack.py"


def _load_stack_module():
    spec = importlib.util.spec_from_file_location("local_host_stack", STACK_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_compose_override_keeps_hot_db_on_nvme_and_loopback_gateway():
    raw = COMPOSE_OVERRIDE.read_text(encoding="utf-8")
    data = yaml.safe_load(raw)
    services = data["services"]

    pg_vols = services["postgres_prod"]["volumes"]
    assert any("ROXIRA_HOT_NVME_DIR" in v and "/var/lib/roxira-hot" in v and ":/var/lib/postgresql/data" in v for v in pg_vols)
    assert not any("/srv/data" in v for v in pg_vols)

    qd_vols = services["qdrant_prod"]["volumes"]
    assert any("ROXIRA_HOT_NVME_DIR" in v and ":/qdrant/storage" in v for v in qd_vols)

    gw_ports = services["nginx_gateway"]["ports"]
    assert len(gw_ports) == 1
    assert gw_ports[0].startswith("127.0.0.1:")

    assert "embeddings" in services["roxira_embeddings"]["profiles"]
    assert not re.search(r"(ghp_|AIza|sk-[A-Za-z0-9]{12,}|BEGIN [A-Z ]*PRIVATE KEY)", raw)


def test_local_host_stack_dry_run_and_apply_with_fakes(tmp_path: Path):
    mod = _load_stack_module()
    hot = tmp_path / "nvme-hot"
    cold = tmp_path / "srv-cold"
    calls: list[tuple[list[str], dict[str, str]]] = []

    def fake_runner(cmd: list[str], env: dict[str, str]) -> int:
        calls.append((cmd, env))
        return 0

    rc_dry = mod.run_stack_action(
        "up",
        repo_root=tmp_path,
        hot_dir=hot,
        cold_dir=cold,
        dry_run=True,
        runner=fake_runner,
    )
    assert rc_dry == 0
    assert calls == []
    assert not hot.exists()
    assert not cold.exists()

    rc_apply = mod.run_stack_action(
        "up",
        repo_root=tmp_path,
        hot_dir=hot,
        cold_dir=cold,
        http_port="18080",
        dry_run=False,
        runner=fake_runner,
    )
    assert rc_apply == 0
    assert (hot / "postgres").is_dir()
    assert (hot / "qdrant").is_dir()
    assert (cold / "backups").is_dir()
    assert (cold / "restore-drill").is_dir()
    assert len(calls) == 1
    cmd, env = calls[0]
    assert "up" in cmd and "-d" in cmd
    assert env["ROXIRA_HOT_NVME_DIR"] == str(hot)
    assert env["ROXIRA_COLD_HDD_DIR"] == str(cold)
    assert env["ROXIRA_LOCAL_HTTP_PORT"] == "18080"
