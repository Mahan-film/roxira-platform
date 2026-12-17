"""Offline unit tests for Bifrost compatibility in scripts/ops/ci_box/lane_runner/lane_readiness.py."""

from __future__ import annotations

import http.server
import json
import sys
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import lane_readiness as lr  # noqa: E402


def _make_stub_repo(tmp_path: Path, *, bifrost_ids: list[str] | None = None) -> Path:
    cfg = tmp_path / "config"
    cfg.mkdir(parents=True, exist_ok=True)
    (cfg / "key_pool.yaml").write_text(
        "gateway:\n  virtual_keys:\n    box-lanes:\n      max_budget_usd: 1\n      models: [agent-free, agent-strong-free]\n",
        encoding="utf-8",
    )
    role_lines = "\n".join(f"      - id: {mid}" for mid in (bifrost_ids or ["acme/coder-v1"]))
    (cfg / "models.yaml").write_text(
        f"roles:\n  bifrost_executor:\n    models:\n{role_lines}\n",
        encoding="utf-8",
    )
    return tmp_path


def _start_server(models: list[str]):
    hits: list[str] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append(self.path)
            if self.path == "/health":
                body = b'{"status":"ok"}'
            elif self.path == "/v1/models":
                body = json.dumps({"data": [{"id": m} for m in models]}).encode()
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, srv.server_address[1], hits


def test_readiness_passes_on_bifrost_health_and_dynamic_models(tmp_path: Path) -> None:
    repo = _make_stub_repo(tmp_path, bifrost_ids=["acme/coder-v1"])
    envf = tmp_path / "gw.env"
    envf.write_text("LLM_GATEWAY_KEY_BOX_LANES=secret-placeholder\n", encoding="utf-8")
    srv, port, hits = _start_server(["acme/coder-v1", "acme/reviewer-v1"])
    try:
        rep = lr.Report()
        spec = lr.check_key_spec(rep, repo)
        conf = {"GATEWAY_URL": f"http://127.0.0.1:{port}/v1", "GATEWAY_ENV": str(envf), "GATEWAY_MODE": "auto"}
        lr.check_live_key(rep, conf, spec, repo, offline=False)
        assert not rep.failed, rep.items
        assert "/health" in hits and "/v1/models" in hits
        assert "/health/liveliness" not in hits
        assert "/key/info" not in hits
        assert any(i.key == "live-key" and i.status == "PASS" for i in rep.items)
    finally:
        srv.shutdown()
        srv.server_close()


def test_readiness_warns_on_exposed_groq_and_fails_on_local_groq_config(tmp_path: Path) -> None:
    repo = _make_stub_repo(tmp_path, bifrost_ids=["acme/coder-v1"])
    envf = tmp_path / "gw.env"
    envf.write_text("BIFROST_API_KEY=secret-placeholder\n", encoding="utf-8")
    srv, port, _ = _start_server(["acme/coder-v1", "groq/fake-model"])
    try:
        rep_warn = lr.Report()
        spec = lr.check_key_spec(rep_warn, repo)
        lr.check_live_key(
            rep_warn,
            {"GATEWAY_URL": f"http://127.0.0.1:{port}/v1", "GATEWAY_ENV": str(envf)},
            spec,
            repo,
            offline=False,
        )
        assert any(i.key == "live-key" and i.status == "WARN" and "groq_exposed" in i.detail for i in rep_warn.items)

        rep_fail = lr.Report()
        lr.check_live_key(
            rep_fail,
            {
                "GATEWAY_URL": f"http://127.0.0.1:{port}/v1",
                "GATEWAY_ENV": str(envf),
                "ALLOWED_MODELS": "groq/fake-model",
            },
            spec,
            repo,
            offline=False,
        )
        assert any(i.key == "live-key" and i.status == "FAIL" for i in rep_fail.items)
    finally:
        srv.shutdown()
        srv.server_close()


def test_readiness_rejects_non_loopback_and_missing_expected_model(tmp_path: Path) -> None:
    repo = _make_stub_repo(tmp_path, bifrost_ids=["acme/expected-v1"])
    envf = tmp_path / "gw.env"
    envf.write_text("KEYPOOL_MASTER_KEY=secret-placeholder\n", encoding="utf-8")

    rep_nl = lr.Report()
    lr.check_live_key(rep_nl, {"GATEWAY_URL": "http://203.0.113.9:4010/v1", "GATEWAY_ENV": str(envf)}, {}, repo, offline=False)
    assert any(i.key == "live-key" and i.status == "FAIL" for i in rep_nl.items)

    srv, port, _ = _start_server(["acme/other-v1"])
    try:
        rep_miss = lr.Report()
        lr.check_live_key(rep_miss, {"GATEWAY_URL": f"http://127.0.0.1:{port}/v1", "GATEWAY_ENV": str(envf)}, {}, repo, offline=False)
        assert any(i.key == "live-key" and i.status == "FAIL" and "missing=" in i.detail for i in rep_miss.items)
    finally:
        srv.shutdown()
        srv.server_close()


def test_readiness_bypasses_http_proxy_for_loopback(tmp_path: Path, monkeypatch) -> None:
    repo = _make_stub_repo(tmp_path, bifrost_ids=["acme/coder-v1"])
    envf = tmp_path / "gw.env"
    envf.write_text("LLM_GATEWAY_KEY=secret-placeholder\n", encoding="utf-8")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
    srv, port, _ = _start_server(["acme/coder-v1"])
    try:
        rep = lr.Report()
        lr.check_live_key(rep, {"GATEWAY_URL": f"http://127.0.0.1:{port}/v1", "GATEWAY_ENV": str(envf)}, {}, repo, offline=False)
        assert any(i.key == "live-key" and i.status == "PASS" for i in rep.items)
    finally:
        srv.shutdown()
        srv.server_close()


def test_readiness_lane_run_conf_blocks_groq_and_allows_bifrost_model(tmp_path: Path) -> None:
    conf_path = tmp_path / "lane-run.conf"
    conf_path.write_text("", encoding="utf-8")
    repo_root = HERE.parents[3]

    rep_bad = lr.Report()
    lr.check_lane_run(rep_bad, repo_root, {"MODEL_GROUP": "groq/fake-model"}, conf_path)
    assert any(i.key == "lane-conf" and i.status == "FAIL" for i in rep_bad.items)

    rep_ok = lr.Report()
    lr.check_lane_run(rep_ok, repo_root, {"MODEL_GROUP": "acme/coder-v1"}, conf_path)
    assert any(i.key == "lane-conf" and i.status == "PASS" for i in rep_ok.items)


def test_readiness_tightened_guards_yaml_parser_and_explicit_legacy_mode(tmp_path: Path) -> None:
    assert lr._is_groq("groq2/fake-model") is True
    assert lr._is_loopback_url("http://localhost:4010/v1") is False
    assert lr._is_loopback_url("http://127.0.0.1:4010/v1") is True

    cfg = tmp_path / "config"
    cfg.mkdir(parents=True, exist_ok=True)
    (cfg / "models.yaml").write_text(
        "roles:\n"
        "    bifrost_executor: # local role\n"
        "        models:\n"
        '            - id: "acme/indented-v1" # inline comment\n'
        "            - id: 'acme/single-v2'\n"
        "            - id: pool/acme/prefixed-v3\n"
        "    other_role:\n"
        "        models:\n"
        "            - id: acme/ignore-me\n",
        encoding="utf-8",
    )
    assert lr.bifrost_role_models(tmp_path) == [
        "acme/indented-v1",
        "acme/single-v2",
        "acme/prefixed-v3",
    ]

    envf = tmp_path / "gw.env"
    envf.write_text("KEYPOOL_MASTER_KEY=secret-placeholder\n", encoding="utf-8")
    srv, port, _ = _start_server(["agent-free"])
    try:
        rep = lr.Report()
        lr.check_live_key(
            rep,
            {"GATEWAY_URL": f"http://127.0.0.1:{port}/v1", "GATEWAY_ENV": str(envf), "GATEWAY_MODE": "auto"},
            {"models": ["agent-free"]},
            tmp_path,
            offline=False,
        )
        # auto mode must NOT fall back to legacy equality check; it validates configured bifrost_* models.
        assert any(i.key == "live-key" and i.status == "FAIL" and "missing=" in i.detail for i in rep.items)
    finally:
        srv.shutdown()
        srv.server_close()


def test_live_key_empty_allowed_models_fails_closed(tmp_path):
    """Fail closed when neither ALLOWED_MODELS nor bifrost_* roles define expected models."""
    import http.server
    import importlib.util
    import json
    import sys
    import threading
    from pathlib import Path

    mod_name = "lane_readiness_empty_allowlist_test"
    spec = importlib.util.spec_from_file_location(
        mod_name,
        Path(__file__).resolve().parent / "lane_readiness.py",
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                body = b'{"status":"ok"}'
            elif self.path == "/v1/models":
                body = json.dumps({"data": [{"id": "mistral/mistral-code-latest"}]}).encode()
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        env_file = tmp_path / "gw.env"
        env_file.write_text("KEYPOOL_MASTER_KEY=placeholder-unit-test-value-123456\n", encoding="utf-8")
        env_file.chmod(0o600)
        conf = {
            "GATEWAY_MODE": "bifrost",
            "GATEWAY_URL": f"http://127.0.0.1:{srv.server_port}/v1",
            "GATEWAY_ENV": str(env_file),
        }
        rep = mod.Report()
        mod.check_live_key(rep, conf, {}, repo_dir=tmp_path, offline=False)
        item = rep.items[0]
        assert item.key == "live-key"
        assert item.status == "FAIL", item.detail
        assert "source=none" in item.detail
    finally:
        srv.shutdown()
        srv.server_close()
