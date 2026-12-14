from __future__ import annotations

from pathlib import Path

from src.factory_pipeline import provider_pool

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_discover_provider_key_slots_returns_names_never_values():
    m_slot_6 = "MISTRAL_" + "API_KEY_6"
    env = {
        "KEYPOOL_MASTER_KEY": "aaaa1111",
        "OPENROUTER_API_KEY_AGENTS": "bbbb1111",
        "GEMINI_API_KEY": "cccc1111",
        "GEMINI_API_KEY_2": "cccc2222",
        "MISTRAL_API_KEY": "dddd1111",
        m_slot_6: "dddd6666",
        "GROQ_API_KEY_3": "eeee3333",
        "SAMBANOVA_API_KEY": "ffff1111",
    }
    slots = provider_pool.discover_provider_key_slots(env)
    assert slots["pool"] == ["KEYPOOL_MASTER_KEY"]
    assert slots["openrouter"] == ["OPENROUTER_API_KEY_AGENTS"]
    assert slots["gemini"] == ["GEMINI_API_KEY", "GEMINI_API_KEY_2"]
    assert slots["mistral"] == ["MISTRAL_API_KEY", m_slot_6]
    assert slots["groq"] == ["GROQ_API_KEY_3"]
    assert slots["sambanova"] == ["SAMBANOVA_API_KEY"]
    serialized = str(slots)
    for v in env.values():
        assert v not in serialized


def test_build_route_plan_prefers_keypool_when_reachable_then_direct_fallbacks():
    env = {
        "KEYPOOL_MASTER_KEY": "aaaa1111",
        "OPENROUTER_API_KEY_AGENTS": "bbbb1111",
        "MISTRAL_API_KEY": "dddd1111",
        "MISTRAL_API_KEY_2": "dddd2222",
        "GEMINI_API_KEY": "cccc1111",
        "GROQ_API_KEY": "eeee1111",
        "SAMBANOVA_API_KEY": "ffff1111",
    }
    routes, diag = provider_pool.build_route_plan(
        REPO_ROOT, env, probe_fn=lambda url, timeout: True
    )
    assert diag["keypool_reachable"] is True
    assert routes[0].provider == "pool"
    assert routes[0].model == "pool/agent-strong-free"
    assert routes[1].provider == "pool"
    assert routes[1].model == "pool/agent-free-paid"
    providers_seen = {r.provider for r in routes}
    assert {"pool", "openrouter", "mistral", "groq", "sambanova"} <= providers_seen
    dump = str([r.public_dict() for r in routes]) + str(diag)
    for secret in env.values():
        assert secret not in dump


def test_build_route_plan_falls_back_when_keypool_unreachable():
    env = {
        "KEYPOOL_MASTER_KEY": "aaaa1111",
        "OPENROUTER_API_KEY_AGENTS": "bbbb1111",
        "MISTRAL_API_KEY": "dddd1111",
    }
    routes, diag = provider_pool.build_route_plan(
        REPO_ROOT, env, probe_fn=lambda url, timeout: False
    )
    assert diag["keypool_reachable"] is False
    assert all(r.provider != "pool" for r in routes)
    assert routes[0].provider == "openrouter"
    assert routes[0].key_slot == "OPENROUTER_API_KEY_AGENTS"


def test_failover_error_classifier_and_redaction():
    assert provider_pool.is_failover_error(1, "", "HTTP 429 Too Many Requests") is True
    assert provider_pool.is_failover_error(1, "", "503 Service Unavailable") is True
    assert provider_pool.is_failover_error(1, "", "403 Forbidden location not supported") is True
    assert provider_pool.is_failover_error(1, "", "SyntaxError: invalid syntax") is False

    dummy_tok = "sk-" + ("a" * 20)
    cleaned = provider_pool.redact_secrets(f"failed with key {dummy_tok}", {"K": dummy_tok})
    assert dummy_tok not in cleaned
    assert "[REDACTED]" in cleaned


def test_parse_executor_usage_and_cost_estimation():
    raw_jsonl = (
        '{"type":"step","usage":{"input_tokens":1000,"output_tokens":500}}\n'
        '{"type":"done","total_cost_usd":0.0012}\n'
    )
    usage = provider_pool.parse_executor_usage(raw_jsonl)
    assert usage == {"tokens_in": 1000, "tokens_out": 500, "cost_usd": 0.0012}

    route = provider_pool.ModelRoute(
        provider="openrouter",
        model="openrouter/test-model",
        key_slot="OPENROUTER_API_KEY",
        price_in_per_1m=1.0,
        price_out_per_1m=2.0,
    )
    assert provider_pool.estimate_cost_usd(route, 100_000, 50_000, None) == 0.2
    assert provider_pool.estimate_cost_usd(route, 100_000, 50_000, 0.05) == 0.05


def test_default_keypool_url_is_raw_url_without_markdown_or_whitespace() -> None:
    from src.factory_pipeline.provider_pool import DEFAULT_KEYPOOL_URL

    assert DEFAULT_KEYPOOL_URL == "http://127.0.0.1:4000"
    assert DEFAULT_KEYPOOL_URL.startswith(("http://", "https://"))
    assert "[" not in DEFAULT_KEYPOOL_URL and "](" not in DEFAULT_KEYPOOL_URL
    assert not any(ch.isspace() for ch in DEFAULT_KEYPOOL_URL)
