"""Offline & isolated loopback tests for scripts/infra/gateway_next/."""
from __future__ import annotations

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
    assert "NO_PROXY=" in env_joined and "no_proxy=" in env_joined
    assert "healthcheck" in svc and "/health" in " ".join(svc["healthcheck"]["test"])


def test_rust_ci_workflow_actions_are_sha_pinned() -> None:
    wf_text = (HERE / "rust-ci.workflow.yml").read_text(encoding="utf-8")
    uses_lines = [ln.strip() for ln in wf_text.splitlines() if "uses:" in ln]
    assert len(uses_lines) >= 3
    for ln in uses_lines:
        assert re.search(r"@[0-9a-f]{40}\b", ln), f"Unpinned action: {ln}"


def test_render_bifrost_dry_run_and_apply_zero_secret_leak(tmp_path: pathlib.Path, capsys) -> None:
    env_p = tmp_path / "test.env"
    secret_a = _fake_secret("groq", "testkey")
    secret_b = _fake_secret("zai", "testkey")
    setup_tok = _fake_secret("setup", "tok")
    env_p.write_text(
        f"GROQ_API_KEY={secret_a}\nZAI_API_KEY={secret_b}\nBIFROST_SETUP_TOKEN={setup_tok}\n",
        encoding="utf-8",
    )
    out_dir = tmp_path / "gen"

    assert rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--json"]) == 0
    out = capsys.readouterr().out
    for s in (secret_a, secret_b, setup_tok):
        assert s not in out
    assert json.loads(out)["setup_token_present"] is True
    assert not out_dir.exists()

    assert rb.main(["--env-file", str(env_p), "--out-dir", str(out_dir), "--apply", "--json"]) == 0
    out2 = capsys.readouterr().out
    for s in (secret_a, secret_b, setup_tok):
        assert s not in out2
    cfg_text = (out_dir / "bifrost-config.json").read_text(encoding="utf-8")
    assert secret_a not in cfg_text and setup_tok not in cfg_text
    assert "env.GROQ_API_KEY" in cfg_text
    assert stat.S_IMODE((out_dir / "bifrost.env").stat().st_mode) == 0o600
    assert (out_dir / "data").is_dir()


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
