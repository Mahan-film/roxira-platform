"""Offline & isolated loopback tests for scripts/infra/gateway_next/."""
from __future__ import annotations

import unittest
import datetime as dt
import json
import pathlib
import re
import stat
import sys
import urllib.error
import urllib.request

import yaml

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import bench_vs_litellm as bench
import cutover_bifrost as cutover
import mock_openai_provider as mock_srv
import render_bifrost as rb
import replay_canary as replay


def _fake_secret(prefix: str, tag: str) -> str:
    return prefix + "-" + tag + "-" + ("9" * 16)


def test_bifrost_compose_v291_digest_bounded_and_hardened() -> None:
    doc = yaml.safe_load((HERE / "docker-compose.bifrost.yml").read_text(encoding="utf-8"))
    svc = doc["services"]["bifrost"]
    image = svc["image"]
    assert image.startswith("maximhq/bifrost:v2.9.1@sha256:")
    assert not image.endswith(":latest")
    assert svc["mem_limit"] == "256m"
    assert float(svc["cpus"]) == 1.0
    assert svc["ports"] == ["127.0.0.1:4010:8080"]
    assert "ALL" in svc["cap_drop"]
    assert "no-new-privileges:true" in svc["security_opt"]
    env_joined = " ".join(svc["environment"])
    assert "APP_HOST=0.0.0.0" in env_joined and "APP_PORT=8080" in env_joined
    assert "NO_PROXY=" not in env_joined and "no_proxy=" not in env_joined
    assert "./generated/bifrost.env" in svc.get("env_file", [])
    assert {"localhost", "127.0.0.1", "host.docker.internal"}.issubset(set(rb.MANDATORY_NO_PROXY_HOSTS))
    assert "healthcheck" in svc and "/health" in " ".join(svc["healthcheck"]["test"])


def test_rust_ci_workflow_actions_are_sha_pinned() -> None:
    wf_text = (HERE / "rust-ci.workflow.yml").read_text(encoding="utf-8")
    uses_lines = [ln.strip() for ln in wf_text.splitlines() if "uses:" in ln]
    assert len(uses_lines) >= 3
    for ln in uses_lines:
        assert re.search(r"@[0-9a-f]{40}\b", ln), f"Unpinned action: {ln}"


def test_render_bifrost_dry_run_and_apply_zero_secret_leak(tmp_path: pathlib.Path, capsys, monkeypatch) -> None:
    for var in (
        "BIFROST_HTTP_PROXY",
        "BIFROST_HTTPS_PROXY",
        "BIFROST_NO_PROXY",
        "KEYPOOL_HTTP_PROXY",
        "KEYPOOL_HTTPS_PROXY",
        "KEYPOOL_NO_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
    ):
        monkeypatch.delenv(var, raising=False)
    env_p = tmp_path / "test.env"
    secret_a = _fake_secret("groq", "testkey")
    secret_b = _fake_secret("zai", "testkey")
    setup_tok = _fake_secret("setup", "tok")
    vk_mac = _fake_secret("vk", "macagents")
    env_p.write_text(
        f"GROQ_API_KEY={secret_a}\nZAI_API_KEY={secret_b}\n"
        f"LLM_GATEWAY_KEY_MAC_AGENTS={vk_mac}\nBIFROST_SETUP_TOKEN={setup_tok}\n",
        encoding="utf-8",
    )
    out_dir = tmp_path / "gen"

    assert rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--json"]) == 0
    out = capsys.readouterr().out
    for s in (secret_a, secret_b, setup_tok, vk_mac):
        assert s not in out
    dry_report = json.loads(out)
    assert dry_report["setup_token_present"] is True
    assert dry_report["virtual_keys"] >= 3
    assert dry_report["active_virtual_keys"] == 1
    assert dry_report["proxy_configured"] is False
    assert not out_dir.exists()

    assert rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--apply", "--json"]) == 0
    out2 = capsys.readouterr().out
    for s in (secret_a, secret_b, setup_tok, vk_mac):
        assert s not in out2
    cfg_text = (out_dir / "bifrost-config.json").read_text(encoding="utf-8")
    for s in (secret_a, secret_b, setup_tok, vk_mac):
        assert s not in cfg_text
    assert "env.GROQ_API_KEY" in cfg_text
    assert "env.LLM_GATEWAY_KEY_MAC_AGENTS" in cfg_text

    cfg = json.loads(cfg_text)
    groq_keys = cfg["providers"]["groq"]["keys"]
    assert groq_keys and groq_keys[0]["models"]
    assert "openai/gpt-oss-120b" in groq_keys[0]["models"]
    assert "base_url" not in cfg["providers"]["groq"]["network_config"]
    assert "custom_provider_config" not in cfg["providers"]["groq"]
    zai_keys = cfg["providers"]["zai"]["keys"]
    assert "glm-4.7-flash" in zai_keys[0]["models"]

    vks = {vk["name"]: vk for vk in cfg["governance"]["virtual_keys"]}
    assert {"mac-agents", "laptop-mahansudo-srv", "box-lanes"}.issubset(vks.keys())
    assert vks["mac-agents"]["value"] == "env.LLM_GATEWAY_KEY_MAC_AGENTS"
    assert vks["mac-agents"]["budgets"] == [{"max_limit": 3.0, "reset_duration": "1d"}]
    mac_prov_map = {pc["provider"]: pc for pc in vks["mac-agents"]["provider_configs"]}
    assert "groq" in mac_prov_map and "openai/gpt-oss-120b" in mac_prov_map["groq"]["allowed_models"]
    assert "zai" in mac_prov_map and "glm-4.7-flash" in mac_prov_map["zai"]["allowed_models"]

    env_text = (out_dir / "bifrost.env").read_text(encoding="utf-8")
    assert f"LLM_GATEWAY_KEY_MAC_AGENTS={vk_mac}" in env_text
    assert "HTTP_PROXY=" not in env_text
    assert stat.S_IMODE((out_dir / "bifrost.env").stat().st_mode) == 0o600
    assert (out_dir / "data").is_dir()


def test_render_bifrost_optional_proxy_env_and_validation(tmp_path: pathlib.Path, capsys, monkeypatch) -> None:
    proxy_secret = _fake_secret("prx", "cred")
    proxy_url = f"http://proxyuser:{proxy_secret}@127.0.0.1:20171"
    monkeypatch.setenv("HTTP_PROXY", proxy_url)
    monkeypatch.setenv("HTTPS_PROXY", proxy_url)
    env_p = tmp_path / "proxy.env"
    env_p.write_text(f"GROQ_API_KEY={_fake_secret('groq', 'px')}\n", encoding="utf-8")
    out_dir = tmp_path / "gen_proxy"

    assert rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--apply", "--json"]) == 0
    out = capsys.readouterr().out
    assert proxy_secret not in out and proxy_url not in out
    assert json.loads(out)["proxy_configured"] is True
    assert proxy_secret not in (out_dir / "bifrost-config.json").read_text(encoding="utf-8")

    env_text = (out_dir / "bifrost.env").read_text(encoding="utf-8")
    assert f"HTTP_PROXY={proxy_url}" in env_text
    assert f"HTTPS_PROXY={proxy_url}" in env_text
    assert "NO_PROXY=localhost,127.0.0.1," in env_text
    assert "no_proxy=localhost,127.0.0.1," in env_text

    try:
        rb.resolve_bifrost_proxy_env({"HTTP_PROXY": f"http://u:{proxy_secret}@bad host:20171"}, {})
        raise AssertionError("expected ValueError for invalid proxy URL")
    except ValueError as exc:
        assert proxy_secret not in str(exc)


def test_mock_openai_provider_completions_and_fault_injection() -> None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with mock_srv.MockOpenAIServer("127.0.0.1", 0, latency_ms=0.0, fail_rate=0.5, fail_status=429) as srv:
        with opener.open(f"{srv.base_url}/health", timeout=3) as resp:
            assert resp.status == 200
            assert json.loads(resp.read().decode("utf-8"))["status"] == "ok"

        payload = json.dumps({"model": "mock-fast", "messages": [{"role": "user", "content": "hi"}]}).encode("utf-8")
        statuses: list[int] = []
        for _ in range(4):
            req = urllib.request.Request(
                f"{srv.base_url}/v1/chat/completions", data=payload, headers={"Content-Type": "application/json"}, method="POST"
            )
            try:
                with opener.open(req, timeout=3) as resp:
                    statuses.append(resp.status)
            except urllib.error.HTTPError as err:
                statuses.append(err.code)
        assert 200 in statuses and 429 in statuses


def test_bench_vs_litellm_mock_mode_outputs_json_and_markdown(capsys) -> None:
    assert bench.main(["--mock", "--requests", "20", "--concurrency", "4", "--mock-latency-ms", "0", "--format", "both"]) == 0
    out = capsys.readouterr().out
    assert '"mock_provider"' in out and '"p99_ms"' in out and "| Target | Mode |" in out


def test_cutover_bifrost_enforces_burnin_lock_and_zero_secret_leak(tmp_path: pathlib.Path, capsys) -> None:
    env_p = tmp_path / "test.env"
    secret = _fake_secret("groq", "cutover")
    env_p.write_text(f"GROQ_API_KEY={secret}\n", encoding="utf-8")
    out_dir = tmp_path / "gen"

    assert cutover.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--json"]) == 0
    out_dry = capsys.readouterr().out
    assert secret not in out_dry
    assert json.loads(out_dry)["mode"] == "dry-run"

    before = dt.datetime(2026, 12, 15, 12, 0, 0, tzinfo=dt.timezone.utc)
    rc_blocked, rep_blocked = cutover.run_cutover(
        pool_path=rb.DEFAULT_POOL,
        env_path=env_p,
        out_dir=out_dir,
        compose_path=HERE / "docker-compose.bifrost.yml",
        bifrost_health_url="http://127.0.0.1:4010/health",
        apply=True,
        now_utc=before,
    )
    assert rc_blocked == cutover.EXIT_BURNIN_LOCKED
    assert rep_blocked["burnin"]["burnin_locked"] is True and rep_blocked["applied"] is False
    assert secret not in json.dumps(rep_blocked)

    after = dt.datetime(2026, 12, 16, 15, 0, 0, tzinfo=dt.timezone.utc)
    with mock_srv.MockOpenAIServer("127.0.0.1", 0) as srv:
        rc_ok, rep_ok = cutover.run_cutover(
            pool_path=rb.DEFAULT_POOL,
            env_path=env_p,
            out_dir=out_dir,
            compose_path=HERE / "docker-compose.bifrost.yml",
            bifrost_health_url=f"{srv.base_url}/health",
            apply=True,
            now_utc=after,
        )
        assert rc_ok == 0 and rep_ok["applied"] is True
        assert secret not in json.dumps(rep_ok)


def test_replay_canary_healthy_parity_and_schema_diff() -> None:
    same, diffs = replay.compare_response_schemas(
        {"id": "1", "choices": [{"message": {"role": "assistant", "content": "ok"}}]},
        {"id": "2", "choices": [{"message": {"role": "assistant", "content": "yes"}}]},
    )
    assert same is True and diffs == []

    same2, diffs2 = replay.compare_response_schemas(
        {"id": "1", "usage": {"total_tokens": 9}},
        {"id": "1", "extra_field": 123},
    )
    assert same2 is False
    assert "missing_key_in_canary:usage" in diffs2
    assert "extra_key_in_canary:extra_field" in diffs2


def test_replay_canary_failover_matrix_and_secret_redaction(capsys) -> None:
    secret_tok = _fake_secret("sk", "canarysecret")
    redacted = replay.redact_secrets(f"Authorization: Bearer {secret_tok} key={secret_tok}")
    assert secret_tok not in redacted
    assert "[REDACTED]" in redacted

    rc = replay.main(["--mock", "--requests", "20", "--concurrency", "4", "--failover-matrix", "--format", "both"])
    assert rc == 0
    out = capsys.readouterr().out
    assert '"parity_pct": 100.0' in out
    assert '"rate_limit_429"' in out
    assert '"unavailable_503"' in out
    assert '"canary_timeout"' in out
    assert "| Failover Scenario |" in out


class TestWave4BifrostRehearsal(unittest.TestCase):
    def test_rehearsal_dry_run_contract_and_port_4000_guard(self) -> None:
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
        import rehearse_bifrost_local as reh
        rep = reh.run_dry_run(port=14010, requests_count=20, concurrency=5)
        self.assertTrue(rep["overall_ok"])
        self.assertTrue(rep["live_port_4000_untouched"])
        self.assertTrue(rep["zero_real_secrets"])
        self.assertEqual(len(rep["offline_seeds"]), 3)
        self.assertIn("fail-key", reh.REHEARSAL_FAIL_KEY)
        self.assertIn('"fail-key"', reh.MOCK_PY)
        cfg = reh.build_rehearsal_config("http://mock-openai:18081")
        key_vals = [k["value"] for k in cfg["providers"]["openai"]["keys"]]
        self.assertIn("env.REHEARSAL_FAIL_KEY", key_vals)
        with self.assertRaises(ValueError):
            reh.run_dry_run(port=4000, requests_count=5, concurrency=1)

    def test_compose_uses_named_volume_and_offline_seeds(self) -> None:
        compose = (pathlib.Path(__file__).resolve().parent / "docker-compose.bifrost.yml").read_text(encoding="utf-8")
        self.assertIn("bifrost_data:/app/data", compose)
        self.assertIn("APP_HOST=0.0.0.0", compose)
        self.assertIn("host.docker.internal:host-gateway", compose)
        self.assertIn("env_file", compose)
        self.assertIn("bifrost_data:/app/data", compose)
        self.assertNotIn("HTTP_PROXY=", compose)
        self.assertIn("/app/data/pricing.json:ro", compose)
        self.assertIn("/app/data/model_parameters.json:ro", compose)
        self.assertIn("/app/data/mcp_library.json:ro", compose)

    def test_review_desk_fixes_wave45(self) -> None:
        compose = (pathlib.Path(__file__).resolve().parent / "docker-compose.bifrost.yml").read_text(encoding="utf-8")
        self.assertNotRegex(compose, r"(?m)^\s*-\s*(?:HTTP_PROXY|HTTPS_PROXY|http_proxy|https_proxy|NO_PROXY|no_proxy)(?:=|$)")
        reh_src = (pathlib.Path(__file__).resolve().parent / "rehearse_bifrost_local.py").read_text(encoding="utf-8")
        self.assertIn("uuid.uuid4().hex[:6]", reh_src)
        self.assertIn("--mock-image", reh_src)
        render_src = (pathlib.Path(__file__).resolve().parent / "render_bifrost.py").read_text(encoding="utf-8")
        self.assertIn("req_url_vars", render_src)


def test_render_bifrost_openrouter_free_uses_key_pool_slot_and_base_url() -> None:
    pool = yaml.safe_load(rb.DEFAULT_POOL.read_text(encoding="utf-8"))
    or_slots = pool["providers"]["openrouter-free"]["keys"]
    assert or_slots, "openrouter-free must define at least one key slot in config/key_pool.yaml"
    assert "OPENROUTER_API_KEY_AGENTS" in or_slots

    cfg, meta = rb.build_bifrost_config(
        pool,
        {or_slots[0], "GROQ_API_KEY"},
        models_path=rb.DEFAULT_MODELS,
    )
    assert meta["keys_per_provider"]["openrouter-free"] == 1
    assert meta["keys_per_provider"]["groq"] == 1
    or_cfg = cfg["providers"]["openrouter-free"]
    assert or_cfg["keys"][0]["name"] == or_slots[0]
    assert or_cfg["keys"][0]["value"] == f"env.{or_slots[0]}"
    assert or_cfg["network_config"]["base_url"] == "https://openrouter.ai/api"
    assert not or_cfg["network_config"]["base_url"].endswith("/v1")
    assert or_cfg["custom_provider_config"]["base_provider_type"] == "openai"
    assert "base_url" not in cfg["providers"]["groq"]["network_config"]
