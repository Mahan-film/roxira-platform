"""Offline unit tests for scripts/infra/gateway_next/."""
from __future__ import annotations

import json
import pathlib
import stat
import sys

import yaml

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import render_bifrost as rb


def test_bifrost_compose_is_pinned_bounded_and_loopback_only() -> None:
    doc = yaml.safe_load((HERE / "docker-compose.bifrost.yml").read_text(encoding="utf-8"))
    svc = doc["services"]["bifrost"]
    assert ":" in svc["image"] and not svc["image"].endswith(":latest")
    assert svc["mem_limit"] == "256m"
    assert svc["ports"] == ["127.0.0.1:4010:8080"]
    assert "ALL" in svc["cap_drop"]


def test_render_bifrost_dry_run_and_apply_zero_secret_leak(tmp_path: pathlib.Path, capsys) -> None:
    env_p = tmp_path / "test.env"
    secret = "sk-bifrost-secret-77777"
    env_p.write_text(f"GROQ_API_KEY={secret}\nZAI_API_KEY=zai-secret-66666\n", encoding="utf-8")
    out_dir = tmp_path / "gen"

    rc = rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--json"])
    assert rc == 0
    out = capsys.readouterr().out
    assert secret not in out
    assert "zai-secret-66666" not in out
    assert not out_dir.exists()

    rc2 = rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--apply", "--json"])
    assert rc2 == 0
    out2 = capsys.readouterr().out
    assert secret not in out2
    cfg_text = (out_dir / "bifrost-config.json").read_text(encoding="utf-8")
    assert secret not in cfg_text
    assert "env.GROQ_API_KEY" in cfg_text
    assert stat.S_IMODE((out_dir / "bifrost.env").stat().st_mode) == 0o600
