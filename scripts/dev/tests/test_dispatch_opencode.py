"""Offline unit tests for scripts/dev/dispatch_opencode.sh and local Bifrost review_desk."""

from __future__ import annotations

import http.server
import json
import os
import subprocess
import textwrap
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DISPATCH = ROOT / "scripts/dev/dispatch_opencode.sh"


def _init_temp_repo(tmp_path: Path) -> Path:
    wt = tmp_path / "wt"
    wt.mkdir()
    subprocess.run(["git", "init", "-b", "feat/test-branch"], cwd=wt, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "test@roxira.local"], cwd=wt, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=wt, check=True)
    (wt / "hello.txt").write_text("base\n", encoding="utf-8")
    subprocess.run(["git", "add", "hello.txt"], cwd=wt, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=wt, check=True, capture_output=True)
    return wt


def _make_stub_bin(tmp_path: Path, *, curl_health: str = "200") -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)

    oc = bin_dir / "opencode"
    oc.write_text(
        textwrap.dedent(
            """\
            #!/usr/bin/env bash
            echo "changed" >> hello.txt
            exit 0
            """
        ),
        encoding="utf-8",
    )
    oc.chmod(0o755)

    curl = bin_dir / "curl"
    curl.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env bash
            printf '%s' {curl_health!r}
            exit 0
            """
        ),
        encoding="utf-8",
    )
    curl.chmod(0o755)
    return bin_dir


def test_via_bifrost_defaults_to_mistral_and_port_4010_without_public_flag(tmp_path: Path) -> None:
    wt = _init_temp_repo(tmp_path)
    bin_dir = _make_stub_bin(tmp_path)
    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env['PATH']}"
    env["BIFROST_API_KEY"] = "test-key"
    env.pop("BIFROST_BASE_URL", None)
    env.pop("LLM_GATEWAY_URL", None)
    env.pop("LOCAL_REVIEW_MAX_TOKENS", None)
    env["ROXIRA_ENV_FILE"] = str(tmp_path / "missing.env")
    env["LLM_GATEWAY_ENV_FILE"] = str(tmp_path / "missing-gw.env")

    res = subprocess.run(
        ["bash", str(DISPATCH), "-w", str(wt), "-p", "ping", "--via-bifrost", "--local-review", "--dry-run"],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
    )
    assert res.returncode == 0, res.stderr
    assert "BIFROST_BASE_URL=http://127.0.0.1:4010/v1" in res.stdout
    assert "pool/mistral/mistral-code-latest" in res.stdout
    assert "4181" not in res.stdout
    assert "--author-family mistral" in res.stdout
    assert "--max-tokens 8192" in res.stdout


def test_rejects_groq_models_and_enforces_public_only_on_free_tier(tmp_path: Path) -> None:
    wt = _init_temp_repo(tmp_path)
    bin_dir = _make_stub_bin(tmp_path)
    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env['PATH']}"
    env["BIFROST_API_KEY"] = "test-key"
    env["ROXIRA_ENV_FILE"] = str(tmp_path / "missing.env")
    env["LLM_GATEWAY_ENV_FILE"] = str(tmp_path / "missing-gw.env")

    res_groq = subprocess.run(
        ["bash", str(DISPATCH), "-w", str(wt), "-p", "ping", "-m", "pool/groq/qwen/qwen3.8-27b", "--dry-run"],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
    )
    assert res_groq.returncode == 2
    assert "Groq is disabled" in res_groq.stderr

    res_free = subprocess.run(
        ["bash", str(DISPATCH), "-w", str(wt), "-p", "ping", "-m", "pool/openrouter-free/nvidia/nemotron-3-ultra-550b-a55b:free", "--dry-run"],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
    )
    assert res_free.returncode == 2
    assert "--public" in res_free.stderr


def test_local_review_desk_diff_file_cross_family_and_blocker_exit_4(tmp_path: Path) -> None:
    received_models: list[str] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            received_models.append(body["model"])
            resp = {
                "choices": [
                    {
                        "message": {
                            "content": (
                                "**Blocker**\n"
                                "- `hello.txt:2` — test blocker finding\n\n"
                                "**Major**\n- none\n\n"
                                "**Minor**\n- none\n\n"
                                "Verdict: blocker"
                            )
                        }
                    }
                ],
                "usage": {"prompt_tokens": 50, "completion_tokens": 20},
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, fmt: str, *args: object) -> None:
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        wt = _init_temp_repo(tmp_path)
        bin_dir = _make_stub_bin(tmp_path, curl_health="200")
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env['PATH']}"
        env["BIFROST_BASE_URL"] = f"http://127.0.0.1:{port}/v1"
        env["BIFROST_API_KEY"] = "test-key"
        env["ROXIRA_ENV_FILE"] = str(tmp_path / "missing.env")
        env["LLM_GATEWAY_ENV_FILE"] = str(tmp_path / "missing-gw.env")

        res = subprocess.run(
            [
                "bash",
                str(DISPATCH),
                "-w",
                str(wt),
                "-p",
                "edit hello",
                "--via-bifrost",
                "--local-review",
                "--fail-on-blocker",
                "-o",
                str(tmp_path / "out"),
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert res.returncode == 4, f"rc={res.returncode} stderr={res.stderr}"
        assert "BLOCKED by local-review-desk" in res.stderr
        assert received_models == ["openrouter-free/nvidia/nemotron-3-ultra-550b-a55b:free"]
    finally:
        srv.shutdown()
        srv.server_close()


def test_opencode_json_has_pool_provider_with_output_limit_and_no_groq() -> None:
    cfg = json.loads((ROOT / "opencode.json").read_text(encoding="utf-8"))
    pool = cfg["provider"]["pool"]
    assert pool["options"]["baseURL"] == "{env:BIFROST_BASE_URL}"
    models = pool["models"]
    for mid in (
        "mistral/mistral-code-latest",
        "openrouter-paid/deepseek/deepseek-v4.1-flash",
        "openrouter-paid/z-ai/glm-5.3-flash",
    ):
        assert mid in models
        assert models[mid]["limit"]["output"] <= 8192
    assert not any("groq" in k.lower() for k in models)


def test_small_model_and_free_reasoning_token_ceiling(tmp_path: Path) -> None:
    cfg = json.loads((ROOT / "opencode.json").read_text(encoding="utf-8"))
    assert cfg["small_model"] == "pool/mistral/ministral-8b-latest"
    small = cfg["provider"]["pool"]["models"]["mistral/ministral-8b-latest"]
    assert small["limit"]["output"] <= 8192

    seen: list[tuple[str, int]] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen.append((body["model"], int(body["max_tokens"])))
            resp = {
                "choices": [
                    {
                        "message": {
                            "content": (
                                "**Blocker**\n- none\n\n"
                                "**Major**\n- none\n\n"
                                "**Minor**\n- none\n\n"
                                "Verdict: no blocker"
                            )
                        }
                    }
                ],
                "usage": {"prompt_tokens": 20, "completion_tokens": 10},
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, fmt: str, *args: object) -> None:
            pass

    diff = tmp_path / "sample.diff"
    diff.write_text(
        "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n",
        encoding="utf-8",
    )
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        env = os.environ.copy()
        env["BIFROST_BASE_URL"] = f"http://127.0.0.1:{port}/v1"
        env["BIFROST_API_KEY"] = "test-key"
        env["LLM_GATEWAY_ENV_FILE"] = str(tmp_path / "missing.env")
        env["REVIEW_DESK_SECRETS"] = str(tmp_path / "missing-sec.env")

        # Free reasoning model gets floored to >= 12000 even when caller asks for 4096.
        r_free = subprocess.run(
            [
                "python3",
                str(ROOT / "scripts/dev/review_desk.py"),
                "--diff-file",
                str(diff),
                "--max-tokens",
                "4096",
                "--gateway-models",
                "acme/nemotron-reasoning-test:free",
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_free.returncode == 0, r_free.stderr
        assert seen[-1] == ("acme/nemotron-reasoning-test:free", 12000)

        # Higher explicit limit (16000) is no longer clamped down to 8192.
        r_high = subprocess.run(
            [
                "python3",
                str(ROOT / "scripts/dev/review_desk.py"),
                "--diff-file",
                str(diff),
                "--max-tokens",
                "16000",
                "--gateway-models",
                "acme/nemotron-reasoning-test:free",
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_high.returncode == 0, r_high.stderr
        assert seen[-1] == ("acme/nemotron-reasoning-test:free", 16000)

        # Non-reasoning model (even with :free suffix) respects caller's explicit 4096 cap.
        r_plain = subprocess.run(
            [
                "python3",
                str(ROOT / "scripts/dev/review_desk.py"),
                "--diff-file",
                str(diff),
                "--max-tokens",
                "4096",
                "--gateway-models",
                "acme/plain-model:free",
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_plain.returncode == 0, r_plain.stderr
        assert seen[-1] == ("acme/plain-model:free", 4096)

        # Model without explicit free tag passed via --gateway-models (unpriced) respects caller's 4096 cap.
        r_untagged = subprocess.run(
            [
                "python3",
                str(ROOT / "scripts/dev/review_desk.py"),
                "--diff-file",
                str(diff),
                "--max-tokens",
                "4096",
                "--gateway-models",
                "openrouter-paid/nvidia/nemotron-3-ultra",
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_untagged.returncode == 0, r_untagged.stderr
        assert seen[-1] == ("openrouter-paid/nvidia/nemotron-3-ultra", 4096)
    finally:
        srv.shutdown()
        srv.server_close()
