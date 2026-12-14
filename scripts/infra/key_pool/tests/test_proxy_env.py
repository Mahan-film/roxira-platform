"""Offline unit tests for optional KeyPool proxy configuration and NO_PROXY safety."""
from __future__ import annotations

import pathlib
import subprocess
import sys

import pytest
import yaml

HERE = pathlib.Path(__file__).resolve()
KEY_POOL_DIR = HERE.parents[1]
if str(KEY_POOL_DIR) not in sys.path:
    sys.path.insert(0, str(KEY_POOL_DIR))

import proxy_env


def test_direct_mode_writes_zero_proxy_lines(tmp_path):
    env_file = tmp_path / "direct.env"
    env_file.write_text("KEYPOOL_MASTER_KEY=dummy-master\nGROQ_API_KEY=dummy-groq\n", encoding="utf-8")
    assert proxy_env.load_proxy_env_from_file(env_file, {}) == {}
    # Even if only NO_PROXY is set without an active proxy URL, nothing is emitted.
    assert proxy_env.resolve_proxy_env({"NO_PROXY": "example.internal"}, {}) == {}


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:10809",
        "https://host.docker.internal:10809",
        "socks5://127.0.0.1:10808",
        "socks5h://host.docker.internal:10808",
        "http://user:pass@host.docker.internal:10809",
    ],
)
def test_valid_proxy_schemes_and_mandatory_no_proxy(url):
    resolved = proxy_env.resolve_proxy_env(
        {"HTTP_PROXY": url, "HTTPS_PROXY": url, "NO_PROXY": "custom.local,localhost"},
        {},
    )
    assert resolved["HTTP_PROXY"] == url
    assert resolved["http_proxy"] == url
    assert resolved["HTTPS_PROXY"] == url
    assert resolved["https_proxy"] == url
    no_proxy_items = resolved["NO_PROXY"].split(",")
    assert resolved["no_proxy"] == resolved["NO_PROXY"]
    for host in proxy_env.MANDATORY_NO_PROXY_HOSTS:
        assert host in no_proxy_items
    assert "custom.local" in no_proxy_items
    assert no_proxy_items.count("localhost") == 1


@pytest.mark.parametrize(
    "bad_url",
    [
        "ftp://proxy.example:21",
        "127.0.0.1:10809",
        "http://",
        "http://bad host:10809",
        "http://127.0.0.1:10809\nINJECTED=1",
        "http://user:topsecretpass@bad host:10809",
        "socks4://127.0.0.1:10808",
    ],
)
def test_invalid_proxy_urls_rejected_without_leaking_credentials(bad_url):
    with pytest.raises(ValueError) as exc_info:
        proxy_env.validate_proxy_url(bad_url, var_name="HTTPS_PROXY")
    msg = str(exc_info.value)
    assert "topsecretpass" not in msg
    assert bad_url not in msg


def test_keypool_specific_env_takes_precedence_over_generic():
    resolved = proxy_env.resolve_proxy_env(
        file_env={"HTTP_PROXY": "http://127.0.0.1:10809"},
        process_env={"KEYPOOL_HTTP_PROXY": "socks5h://host.docker.internal:10808"},
    )
    assert resolved["HTTP_PROXY"] == "socks5h://host.docker.internal:10808"
    assert "HTTPS_PROXY" not in resolved


def test_compose_has_host_gateway_and_no_empty_proxy_env():
    compose_data = yaml.safe_load((KEY_POOL_DIR / "docker-compose.keypool.yml").read_text(encoding="utf-8"))
    svc = compose_data["services"]["keypool"]
    assert "host.docker.internal:host-gateway" in (svc.get("extra_hosts") or [])
    env_block = svc.get("environment") or {}
    # Must never hardcode HTTP_PROXY/HTTPS_PROXY in compose environment (empty string breaks LiteLLM).
    for forbidden in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        assert forbidden not in env_block


def test_install_sh_syntax_and_no_secret_echo():
    install_sh = KEY_POOL_DIR / "install.sh"
    res = subprocess.run(["bash", "-n", str(install_sh)], capture_output=True, text=True, check=False)
    assert res.returncode == 0, res.stderr
    text = install_sh.read_text(encoding="utf-8")
    assert "proxy_env.load_proxy_env_from_file" in text
    assert "URL redacted" in text
