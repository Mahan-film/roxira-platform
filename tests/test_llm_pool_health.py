"""Unit tests for scripts/dev/llm_pool.py --health status reasons and secret hygiene (#413)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture()
def llm_pool_mod():
    dev_dir = str(ROOT / "scripts/dev")
    added = False
    if dev_dir not in sys.path:
        sys.path.insert(0, dev_dir)
        added = True
    try:
        spec = importlib.util.spec_from_file_location("llm_pool_test_mod", ROOT / "scripts/dev/llm_pool.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        yield mod
    finally:
        if added and dev_dir in sys.path:
            sys.path.remove(dev_dir)


def _sample_pool() -> dict:
    return {
        "gateway": {"master_key_env": "LLM_GW_MASTER_KEY"},
        "providers": {
            "mistral": {
                "base_url": "https://api.mistral.example/v1",
                "litellm_prefix": "mistral",
                "key_envs": ["MISTRAL_API_KEY"],
                "models": [{"id": "test-model-a"}],
                "tier": "free",
                "data_policy": "may-log",
            },
            "groq": {
                "base_url": "https://api.groq.example/v1",
                "litellm_prefix": "groq",
                "key_envs": ["GROQ_API_KEY"],
                "models": [{"id": "test-model-b"}],
                "tier": "free",
                "data_policy": "may-log",
            },
            "openrouter": {
                "base_url": "https://openrouter.example/v1",
                "litellm_prefix": "openrouter",
                "key_envs": ["OPENROUTER_API_KEY"],
                "models": [{"id": "test-model-c"}],
                "tier": "free",
                "data_policy": "may-log",
            },
            "google": {
                "base_url": "https://google.example/v1",
                "litellm_prefix": "gemini",
                "key_envs": ["GEMINI_API_KEY"],
                "models": [{"id": "test-model-d"}],
                "tier": "free",
                "data_policy": "may-log",
            },
        },
        "groups": {
            "agent-free": {
                "providers": ["mistral", "groq", "openrouter", "google"],
            }
        },
    }


def test_health_prints_reason_per_status_and_leaks_no_secret_values(llm_pool_mod, capsys) -> None:
    pool = _sample_pool()
    secrets = {
        "MISTRAL_API_KEY": "placeholder-one",
        "GROQ_API_KEY": "placeholder-two",
        "OPENROUTER_API_KEY": "placeholder-three",
        "GEMINI_API_KEY": "placeholder-four",
    }
    status_by_host = {
        "mistral.example": 402,
        "groq.example": 403,
        "openrouter.example": 429,
        "google.example": 200,
    }

    def fake_post(url: str, headers: dict, body: dict, timeout: float):
        for host, code in status_by_host.items():
            if host in url:
                return code, None
        return 500, None

    rc = llm_pool_mod.health(pool, secrets, gateway=None, post=fake_post)
    out = capsys.readouterr().out

    assert rc == 1
    assert "402 (budget)" in out
    assert "403 (blocked IP)" in out
    assert "429 (demand)" in out
    assert "ok" in out
    for secret_val in secrets.values():
        assert secret_val not in out


def test_health_gateway_mode_prints_reasons_and_leaks_no_key(llm_pool_mod, capsys) -> None:
    pool = _sample_pool()
    gw_secret = "placeholder-gw"
    env = {"LLM_GW_MASTER_KEY": gw_secret}

    def fake_post(url: str, headers: dict, body: dict, timeout: float):
        return 429, None

    rc = llm_pool_mod.health(pool, env, gateway="http://127.0.0.1:4000", post=fake_post, key=gw_secret)
    out = capsys.readouterr().out

    assert rc == 1
    assert "429 (demand)" in out
    assert gw_secret not in out
