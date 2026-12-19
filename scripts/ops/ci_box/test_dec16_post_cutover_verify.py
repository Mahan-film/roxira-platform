"""100% offline unit tests for scripts/ops/ci_box/dec16_post_cutover_verify.py."""
from __future__ import annotations

import json
import pathlib
import sys
from datetime import datetime, timezone

HERE = pathlib.Path(__file__).resolve()
if str(HERE.parent) not in sys.path:
    sys.path.insert(0, str(HERE.parent))

import dec16_post_cutover_verify as verify_mod


def _make_fixtures(tmp_path: pathlib.Path) -> tuple[verify_mod.VerifyConfig, list[str]]:
    secrets_list = [
        "mk-secret-999111",
        "gsk-secret-111111",
        "gsk-secret-222222",
        "aai-secret-333333",
        "aai-secret-444444",
    ]
    env_p = tmp_path / "post.env"
    env_p.write_text(
        "\n".join([
            f"KEYPOOL_MASTER_KEY={secrets_list[0]}",
            f"GROQ_API_KEY={secrets_list[1]}",
            f"GROQ_API_KEY_2={secrets_list[2]}",
            f"ASSEMBLYAI_API_KEYS={secrets_list[3]},{secrets_list[4]}",
        ]) + "\n",
        encoding="utf-8",
    )
    ds_p = tmp_path / "legal_rag_dev_200.jsonl"
    ds_p.write_text(
        "\n".join(
            json.dumps({
                "id": f"q{i}",
                "question": f"سؤال {i}",
                "expected_law": "قانون مدنی",
                "expected_article": i + 1,
            })
            for i in range(25)
        ) + "\n",
        encoding="utf-8",
    )
    eval_script = tmp_path / "eval_gates.py"
    eval_script.write_text("# stub\n", encoding="utf-8")
    cfg = verify_mod.VerifyConfig(
        repo_root=tmp_path,
        env_file=env_p,
        dataset_path=ds_p,
        eval_script=eval_script,
        limit=20,
    )
    return cfg, secrets_list


def test_dry_run_default_makes_zero_live_calls_and_leaks_zero_secrets(tmp_path: pathlib.Path) -> None:
    cfg, secrets_list = _make_fixtures(tmp_path)
    called: list[str] = []

    def fail_http(url: str, _hdrs):
        called.append(url)
        raise AssertionError("dry-run must never perform HTTP requests")

    def fail_cmd(cmd, _cwd):
        called.append(" ".join(cmd))
        raise AssertionError("dry-run must never run live eval subprocesses")

    now = datetime(2026, 12, 16, 14, 15, 0, tzinfo=timezone.utc)
    rep = verify_mod.run_verification(
        cfg=cfg,
        live=False,
        now=now,
        process_env={},
        http_get=fail_http,
        cmd_runner=fail_cmd,
    )
    assert rep["overall_ok"] is True
    assert rep["mode"] == "dry-run"
    assert called == []
    by_name = {lr["layer"]: lr for lr in rep["layers"]}
    assert by_name["layer2_voice_phone_agent"]["details"]["groq_active_count"] == 2
    assert by_name["layer2_voice_phone_agent"]["details"]["assemblyai_active_count"] == 2
    assert by_name["layer3_qdrant_retrieval"]["details"]["safe_dst_collection"] == "iran_laws_v8h_20261216_1415"
    assert by_name["layer4_smartjudge_e2e"]["details"]["effective_limit"] == 20

    text_and_json = verify_mod.format_report(rep) + json.dumps(rep)
    for sec in secrets_list:
        assert sec not in text_and_json


def test_live_all_four_layers_pass_with_collision_free_dst_and_zero_secret_leak(tmp_path: pathlib.Path) -> None:
    cfg, secrets_list = _make_fixtures(tmp_path)
    now = datetime(2026, 12, 16, 14, 15, 30, tzinfo=timezone.utc)

    def mock_http(url: str, hdrs):
        if url.endswith("/health/liveliness"):
            return 200, "I'm alive!"
        if url.endswith("/v1/models"):
            assert hdrs.get("Authorization") == f"Bearer {secrets_list[0]}"
            return 200, json.dumps({
                "data": [
                    {"id": "zai/glm-5"},
                    {"id": "runcrate/deepseek"},
                    {"id": "zai-vision/glm-4v"},
                    {"id": "private/local"},
                ]
            })
        if url == "http://127.0.0.1:7880":
            return 200, "OK"
        if url.endswith("/collections"):
            return 200, json.dumps({
                "result": {
                    "collections": [
                        {"name": "iran_laws_v6"},
                        {"name": "iran_laws_v8h_20261216_1415"},
                    ]
                }
            })
        return 404, "not found"

    def mock_cmd(cmd, _cwd):
        assert "pr-gate" in cmd
        assert "--manifest" in cmd
        manifest_path = pathlib.Path(cmd[cmd.index("--manifest") + 1])
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert len(manifest_data["cases"]) == 20
        assert manifest_data["cases"][0]["expected_articles"] == ["1"]
        return 0, json.dumps({
            "mode": "pr_gate",
            "passed": True,
            "llm_cost_usd": 0.0,
            "post_answer_verifier_pass_rate": 0.95,
            "blocked_repealed_or_ghost_citations": 3,
            "splits": {"dev": {"n": 20, "hits_at_k": 19, "recall_at_5": 0.95}},
        }, indent=2)

    rep = verify_mod.run_verification(
        cfg=cfg,
        live=True,
        now=now,
        process_env={},
        http_get=mock_http,
        cmd_runner=mock_cmd,
    )
    assert rep["overall_ok"] is True, rep
    by_name = {lr["layer"]: lr for lr in rep["layers"]}
    assert by_name["layer1_keypool"]["status"] == "PASS"
    assert by_name["layer2_voice_phone_agent"]["status"] == "PASS"
    assert by_name["layer3_qdrant_retrieval"]["status"] == "PASS"
    # Collision with _1415 must automatically advance to _141530
    assert by_name["layer3_qdrant_retrieval"]["details"]["safe_dst_collection"] == "iran_laws_v8h_20261216_141530"
    assert by_name["layer4_smartjudge_e2e"]["status"] == "PASS"
    assert by_name["layer4_smartjudge_e2e"]["details"]["post_answer_verifier_pass_rate"] == 0.95
    assert by_name["layer4_smartjudge_e2e"]["details"]["blocked_repealed_or_ghost_citations"] == 3

    text_and_json = verify_mod.format_report(rep) + json.dumps(rep)
    for sec in secrets_list:
        assert sec not in text_and_json


def test_live_fails_when_keypool_group_or_base_collection_missing(tmp_path: pathlib.Path) -> None:
    cfg, _ = _make_fixtures(tmp_path)
    now = datetime(2026, 12, 16, 14, 20, 0, tzinfo=timezone.utc)

    def mock_http(url: str, _hdrs):
        if url.endswith("/health/liveliness"):
            return 200, "ok"
        if url.endswith("/v1/models"):
            return 200, json.dumps({"data": [{"id": "zai/glm-5"}]})
        if url == "http://127.0.0.1:7880":
            return 200, "ok"
        if url.endswith("/collections"):
            return 200, json.dumps({"result": {"collections": []}})
        return 500, "err"

    rep = verify_mod.run_verification(
        cfg=cfg,
        live=True,
        now=now,
        process_env={},
        http_get=mock_http,
        cmd_runner=lambda _c, _d: (0, '{"post_answer_verifier_pass_rate": 1.0, "blocked_citations": 0}'),
    )
    assert rep["overall_ok"] is False
    by_name = {lr["layer"]: lr for lr in rep["layers"]}
    assert by_name["layer1_keypool"]["status"] == "FAIL"
    assert set(by_name["layer1_keypool"]["details"]["missing_groups"]) == {"runcrate", "zai-vision", "private"}
    assert by_name["layer3_qdrant_retrieval"]["status"] == "FAIL"


def test_layer4_real_eval_gates_cli_pr_gate_and_validate(tmp_path: pathlib.Path) -> None:
    cfg, _ = _make_fixtures(tmp_path)
    repo_root = HERE.parents[3]
    real_eval_script = repo_root / "scripts" / "eval" / "eval_gates.py"
    now = datetime(2026, 12, 16, 15, 0, 0, tzinfo=timezone.utc)

    for subcmd in ("validate", "pr-gate"):
        cfg_real = verify_mod.VerifyConfig(
            repo_root=repo_root,
            env_file=cfg.env_file,
            dataset_path=cfg.dataset_path,
            eval_script=real_eval_script,
            eval_subcommand=subcmd,
            limit=10,
        )
        res = verify_mod._verify_layer4_smartjudge_e2e(
            cfg_real,
            live=True,
            now=now,
            cmd_runner=verify_mod.default_cmd_runner,
        )
        assert res.status == "PASS", res
        assert res.details["exit_code"] == 0
        assert res.details["manifest_case_count"] == 10
        if subcmd == "pr-gate":
            assert res.details["llm_cost_usd"] == 0.0
            assert res.details["recall_at_5"] is not None
            assert res.details["evaluated_cases"] == 10


def test_layer4_fails_closed_on_bad_jsonl_and_unsupported_subcommand(tmp_path: pathlib.Path) -> None:
    import pytest

    cfg, _ = _make_fixtures(tmp_path)
    bad_ds = tmp_path / "bad.jsonl"
    bad_ds.write_text("{not-json\n", encoding="utf-8")
    cfg_bad = verify_mod.VerifyConfig(
        repo_root=tmp_path,
        env_file=cfg.env_file,
        dataset_path=bad_ds,
        eval_script=cfg.eval_script,
        limit=5,
    )
    res = verify_mod._verify_layer4_smartjudge_e2e(
        cfg_bad,
        live=True,
        now=datetime(2026, 12, 16, 15, 0, 0, tzinfo=timezone.utc),
        cmd_runner=lambda _c, _d: (0, "{}"),
    )
    assert res.status == "FAIL"

    with pytest.raises(ValueError):
        verify_mod._build_eval_cmd(cfg.eval_script, "unknown-sub", bad_ds)
