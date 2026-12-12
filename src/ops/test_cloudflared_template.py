from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_PATH = REPO_ROOT / "scripts/ops/ci_box/local_host/cloudflared-config.yml.tmpl"
RENDER_SCRIPT = REPO_ROOT / "scripts/ops/ci_box/local_host/render_cloudflared.py"


def _load_render_module():
    spec = importlib.util.spec_from_file_location("render_cloudflared", RENDER_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_template_has_no_secrets_and_covers_three_domains():
    raw = TEMPLATE_PATH.read_text(encoding="utf-8")
    assert not re.search(r"(ghp_|AIza|sk-[A-Za-z0-9]{12,}|eyJ[A-Za-z0-9_-]{10,})", raw)
    assert not re.search(r"\b(?!127\.0\.0\.1\b)\d{1,3}(?:\.\d{1,3}){3}\b", raw)

    mod = _load_render_module()
    rendered = mod.render_cloudflared_config(
        tunnel_id="11111111-2222-4333-8444-555555555555",
        credentials_file="/etc/cloudflared/tunnel-creds.json",
        local_port=8080,
    )
    cfg = yaml.safe_load(rendered)
    assert cfg["tunnel"] == "11111111-2222-4333-8444-555555555555"
    assert cfg["credentials-file"] == "/etc/cloudflared/tunnel-creds.json"

    hosts = {entry.get("hostname"): entry["service"] for entry in cfg["ingress"] if "hostname" in entry}
    for domain in ("ghazihoushmand.ir", "roxira.ir", "roxira.net"):
        assert hosts[domain] == "http://127.0.0.1:8080"
        assert hosts[f"www.{domain}"] == "http://127.0.0.1:8080"
    assert cfg["ingress"][-1] == {"service": "http_status:404"}


def test_render_cloudflared_rejects_invalid_inputs():
    mod = _load_render_module()
    with pytest.raises(ValueError, match="Invalid tunnel_id"):
        mod.render_cloudflared_config(
            tunnel_id="REPLACE_ME",
            credentials_file="/etc/cloudflared/creds.json",
        )
    with pytest.raises(ValueError, match="local_port"):
        mod.render_cloudflared_config(
            tunnel_id="11111111-2222-4333-8444-555555555555",
            credentials_file="/etc/cloudflared/creds.json",
            local_port=80,
        )
