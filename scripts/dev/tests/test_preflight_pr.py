"""Offline unit tests for scripts/dev/preflight_pr.sh using isolated temp git repos."""

from __future__ import annotations

import http.server
import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "scripts/dev/preflight_pr.sh"


def _init_repo(tmp_path: Path, *, symlink_review_desk: bool = False) -> Path:
    repo = tmp_path / "repo"
    (repo / "scripts/dev/tests").mkdir(parents=True, exist_ok=True)
    (repo / "scripts/ci").mkdir(parents=True, exist_ok=True)
    (repo / "docs").mkdir(parents=True, exist_ok=True)

    shutil.copy2(SCRIPT, repo / "scripts/dev/preflight_pr.sh")
    (repo / "scripts/dev/preflight_pr.sh").chmod(0o755)
    (repo / "scripts/ci/check_agent_guards.py").write_text(
        "print('agent guards: 0 finding(s)')\n", encoding="utf-8"
    )
    (repo / "docs/a.md").write_text("hello\n", encoding="utf-8")
    (repo / "scripts/dev/sample.py").write_text("x = 1\n", encoding="utf-8")
    if symlink_review_desk:
        os.symlink(ROOT / "scripts/dev/review_desk.py", repo / "scripts/dev/review_desk.py")

    def git(*args: str) -> None:
        subprocess.run(["git", *args], cwd=str(repo), check=True, capture_output=True, text=True)

    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    git("add", "-A")
    git("commit", "-m", "init")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    return repo


def _base_env(tmp_path: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.pop("PREFLIGHT_PR_RUNNING_ROOT", None)
    env["PREFLIGHT_PYTHON"] = sys.executable
    env["REVIEW_DESK_SECRETS"] = str(tmp_path / "missing_secrets.env")
    env["LLM_GATEWAY_ENV_FILE"] = str(tmp_path / "missing_gw.env")
    return env


def test_preflight_dry_run_maps_tests_and_shell_files(tmp_path: Path) -> None:
    repo = _init_repo(tmp_path)
    (repo / "scripts/dev/hub_autopilot.sh").write_text("#!/usr/bin/env bash\n", encoding="utf-8")
    (repo / "scripts/dev/review_desk.py").write_text("# stub\n", encoding="utf-8")
    (repo / "scripts/dev/tests/test_hub_autopilot.py").write_text("# stub\n", encoding="utf-8")
    (repo / "scripts/dev/tests/test_review_desk.py").write_text("# stub\n", encoding="utf-8")
    (repo / "scripts/dev/tests/test_preflight_pr.py").write_text("# stub\n", encoding="utf-8")
    with (repo / "scripts/dev/preflight_pr.sh").open("a", encoding="utf-8") as fh:
        fh.write("\n# touched\n")

    res = subprocess.run(
        ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--dry-run"],
        cwd=str(repo),
        env=_base_env(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"
    assert "scripts/dev/hub_autopilot.sh" in res.stdout
    assert "scripts/dev/preflight_pr.sh" in res.stdout
    assert "scripts/dev/tests/test_hub_autopilot.py" in res.stdout
    assert "scripts/dev/tests/test_review_desk.py" in res.stdout
    assert "scripts/dev/tests/test_preflight_pr.py" in res.stdout
    assert "check_agent_guards.py" in res.stdout
    assert "--chunk-chars 30000" in res.stdout


def test_preflight_blocks_same_repo_recursion(tmp_path: Path) -> None:
    repo = _init_repo(tmp_path)
    env = _base_env(tmp_path)
    env["PREFLIGHT_PR_RUNNING_ROOT"] = str(repo.resolve())
    res = subprocess.run(
        ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--dry-run"],
        cwd=str(repo),
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert res.returncode == 2
    assert "recursive invocation blocked" in res.stderr


def test_preflight_skips_local_review_when_gateway_down(tmp_path: Path) -> None:
    repo = _init_repo(tmp_path)
    (repo / "docs/a.md").write_text("hello\nworld\n", encoding="utf-8")

    res = subprocess.run(
        ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--gateway-url", "http://127.0.0.1:9/v1"],
        cwd=str(repo),
        env=_base_env(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"
    assert "SKIP local-review" in res.stdout
    assert "preflight_pr: PASS" in res.stdout


def test_preflight_rejects_non_loopback_gateway_url(tmp_path: Path) -> None:
    repo = _init_repo(tmp_path)
    (repo / "docs/a.md").write_text("hello\nworld\n", encoding="utf-8")

    res = subprocess.run(
        ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--gateway-url", "http://203.0.113.1:4010/v1"],
        cwd=str(repo),
        env=_base_env(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"
    assert "non-127.0.0.1 gateway URL rejected" in res.stdout


def test_preflight_runs_chunked_local_review_against_stub(tmp_path: Path) -> None:
    repo = _init_repo(tmp_path, symlink_review_desk=True)
    (repo / "scripts/dev/sample.py").write_text("x = 2\n", encoding="utf-8")

    class StubHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/health":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"status":"ok"}')
            else:
                self.send_response(404)
                self.end_headers()

        def do_POST(self):
            ln = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(ln)
            body = json.dumps(
                {
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    {
                                        "blocker": [],
                                        "major": [],
                                        "minor": [],
                                        "notes": ["stub ok"],
                                        "verdict": "no blocker",
                                    }
                                )
                            }
                        }
                    ],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 5},
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        env = _base_env(tmp_path)
        env["BIFROST_API_KEY"] = "test-placeholder-key"
        env["REVIEW_DESK_CHUNK_PAUSE"] = "0"
        res = subprocess.run(
            ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--gateway-url", f"http://127.0.0.1:{port}/v1"],
            cwd=str(repo),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"
        assert "Verdict: no blocker" in res.stdout
        assert "preflight_pr: PASS" in res.stdout

        # Also accept loopback gateway URL without /v1 suffix
        res_no_v1 = subprocess.run(
            ["bash", "scripts/dev/preflight_pr.sh", "--base", "origin/main", "--gateway-url", f"http://127.0.0.1:{port}"],
            cwd=str(repo),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert res_no_v1.returncode == 0, f"stdout={res_no_v1.stdout}\nstderr={res_no_v1.stderr}"
        assert "Verdict: no blocker" in res_no_v1.stdout
        assert "preflight_pr: PASS" in res_no_v1.stdout
    finally:
        srv.shutdown()
        srv.server_close()
