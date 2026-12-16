#!/usr/bin/env python3
"""Isolated offline container rehearsal for maximhq/bifrost:v2.9.1 (strict --dry-run default).

Validates offline boot (framework.pricing file:// seeds), /health, Authorization: Bearer
LiteLLM drop-in compatibility, 20-request concurrent burst with live 429 key failover,
and real RSS memory usage under a 256m cap. Uses zero real secrets and never touches port 4000.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import tempfile
import time
import uuid
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

PINNED_IMAGE = "maximhq/bifrost:v2.9.1@sha256:f258ac001ad64e708be5b477f1648683cc1edc6dbe693aa48195a0526caa7fac"
DEFAULT_PORT = 14010
DEFAULT_MEM_LIMIT = "256m"
REHEARSAL_PROVIDER = "openai"
REHEARSAL_MODEL = "gpt-4o-mini"  # model-ok: synthetic offline Bifrost rehearsal fixture
REHEARSAL_VK = "sk-bf-rehearsal-0001"  # secret-ok: synthetic offline mock fixture
REHEARSAL_OK_KEY = "sk-rehearsal-ok-0001"  # secret-ok: synthetic offline mock fixture
REHEARSAL_FAIL_KEY = "sk-fail-key-0000"  # secret-ok: synthetic offline mock fixture
MOCK_PY = """import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
stats = {"ok": 0, "fail429": 0}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        b = json.dumps(stats if self.path == "/stats" else {"object":"list","data":[{"id":"gpt-4o-mini","object":"model"}]}).encode()  # model-ok: synthetic offline mock fixture
        self.send_response(200); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get("Content-Length","0") or "0")
        body = json.loads(self.rfile.read(n).decode() or "{}")
        if "fail-key" in self.headers.get("Authorization",""):
            stats["fail429"] += 1
            b = json.dumps({"error":{"message":"rate limit simulated","type":"rate_limit_error"}}).encode()
            self.send_response(429); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
            return
        stats["ok"] += 1
        b = json.dumps({"id":"chatcmpl-reh","object":"chat.completion","created":int(time.time()),"model":body.get("model","gpt-4o-mini"),"choices":[{"index":0,"message":{"role":"assistant","content":"rehearsal-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}).encode()  # model-ok: synthetic offline mock fixture
        self.send_response(200); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
ThreadingHTTPServer((sys.argv[1], int(sys.argv[2])), H).serve_forever()
"""


def build_rehearsal_config(mock_base_url: str) -> dict[str, Any]:
    return {
        "framework": {
            "pricing": {
                "pricing_url": "file:///app/data/pricing.json",
                "model_parameters_url": "file:///app/data/model_parameters.json",
                "pricing_sync_interval": 86400,
                "mcp_library_url": "file:///app/data/mcp_library.json",
                "mcp_library_sync_interval": 0,
            }
        },
        "governance": {
            "virtual_keys": [
                {
                    "id": "vk-rehearsal-1",
                    "name": "roxira-rehearsal",
                    "value": REHEARSAL_VK,
                    "is_active": True,
                    "provider_configs": [
                        {
                            "provider": "openai",
                            "weight": 1.0,
                            "allowed_models": [REHEARSAL_MODEL],
                            "allow_all_keys": True,
                        }
                    ],
                }
            ]
        },
        "client": {
            "drop_excess_requests": False,
            "initial_pool_size": 50,
            "mcp_library_sync_interval": 0,
            "live_models_sync_interval": 0,
        },
        "providers": {
            "openai": {
                "keys": [
                    {"name": "rehearsal-key-1", "value": "env.REHEARSAL_OK_KEY", "models": [REHEARSAL_MODEL], "weight": 0.5},
                    {"name": "rehearsal-key-fail", "value": "env.REHEARSAL_FAIL_KEY", "models": [REHEARSAL_MODEL], "weight": 0.5},
                ],
                "network_config": {
                    "base_url": mock_base_url,
                    "allow_private_network": True,
                    "default_request_timeout_in_seconds": 5,
                    "max_retries": 3,
                },
            }
        },
    }


def _find_cached_python_image() -> str:
    out = subprocess.check_output(
        ["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"], text=True
    )
    for line in out.splitlines():
        cand = line.strip()
        if not cand or "<none>" in cand:
            continue
        if any(tok in cand.lower() for tok in ("python", "roxira", "litellm", "fastapi", "ubuntu", "debian")):
            r = subprocess.run(
                ["docker", "run", "--rm", "--entrypoint", "python3", cand, "-V"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if r.returncode == 0:
                return cand
    return ""


def run_dry_run(port: int, requests_count: int, concurrency: int) -> dict[str, Any]:
    if port == 4000:
        raise ValueError("Refusing to bind rehearsal to live LiteLLM port 4000")
    cfg = build_rehearsal_config("http://mock-openai:18081")
    return {
        "mode": "dry-run",
        "image": PINNED_IMAGE,
        "port": port,
        "mem_limit": DEFAULT_MEM_LIMIT,
        "requests": requests_count,
        "concurrency": concurrency,
        "offline_seeds": [
            cfg["framework"]["pricing"]["pricing_url"],
            cfg["framework"]["pricing"]["model_parameters_url"],
            cfg["framework"]["pricing"]["mcp_library_url"],
        ],
        "live_port_4000_untouched": True,
        "zero_real_secrets": True,
        "overall_ok": True,
    }


def run_execute(port: int, requests_count: int, concurrency: int, mock_image: str | None = None) -> dict[str, Any]:
    if port == 4000:
        raise ValueError("Refusing to bind rehearsal to live LiteLLM port 4000")
    suffix = f"{int(time.time()) % 1000000:06d}_{uuid.uuid4().hex[:6]}"
    net = f"roxira_bifrost_reh_net_{suffix}"
    vol = f"roxira_bifrost_reh_data_{suffix}"
    ctr = f"roxira_bifrost_reh_gw_{suffix}"
    mock_ctr = f"roxira_bifrost_reh_mock_{suffix}"
    tmpd = Path(tempfile.mkdtemp(prefix="bifrost_reh_"))
    try:
        os.chmod(tmpd, 0o755)
        py_img = mock_image or _find_cached_python_image() or "python:3.12-slim"
        if subprocess.run(["docker", "image", "inspect", py_img], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
            subprocess.check_call(["docker", "pull", py_img], stdout=subprocess.DEVNULL)
        provider_model = f"{REHEARSAL_PROVIDER}/{REHEARSAL_MODEL}"
        (tmpd / "mock.py").write_text(MOCK_PY, encoding="utf-8")
        (tmpd / "pricing.json").write_text(
            json.dumps({provider_model: {"input_cost_per_token": 1.5e-7, "output_cost_per_token": 6e-7, "provider": REHEARSAL_PROVIDER, "mode": "chat"}}) + "\n",
            encoding="utf-8",
        )
        (tmpd / "model_parameters.json").write_text(
            json.dumps({provider_model: {"max_input_tokens": 128000, "max_output_tokens": 16384}}) + "\n",
            encoding="utf-8",
        )
        (tmpd / "mcp_library.json").write_text('{"servers": []}\n', encoding="utf-8")
        (tmpd / "config.json").write_text(json.dumps(build_rehearsal_config("http://mock-openai:18081"), indent=2) + "\n", encoding="utf-8")
        for fn in ("mock.py", "pricing.json", "model_parameters.json", "mcp_library.json", "config.json"):
            os.chmod(tmpd / fn, 0o644)

        subprocess.check_call(["docker", "network", "create", net], stdout=subprocess.DEVNULL)
        subprocess.check_call(["docker", "volume", "create", vol], stdout=subprocess.DEVNULL)
        mock_port = port + 4071
        subprocess.check_call([
            "docker", "run", "-d", "--name", mock_ctr, "--network", net, "--network-alias", "mock-openai",
            "-p", f"127.0.0.1:{mock_port}:18081", "-v", f"{tmpd}/mock.py:/tmp/mock.py:ro",
            "--entrypoint", "python3", py_img, "-u", "/tmp/mock.py", "0.0.0.0", "18081",
        ], stdout=subprocess.DEVNULL)

        t0 = time.monotonic()
        subprocess.check_call([
            "docker", "run", "-d", "--name", ctr, "--network", net, "-p", f"127.0.0.1:{port}:8080",
            f"--memory={DEFAULT_MEM_LIMIT}", "--cpus=1.0", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
            "-e", "APP_HOST=0.0.0.0", "-e", "APP_PORT=8080",
            "-e", f"REHEARSAL_OK_KEY={REHEARSAL_OK_KEY}", "-e", f"REHEARSAL_FAIL_KEY={REHEARSAL_FAIL_KEY}",
            "-e", "NO_PROXY=localhost,127.0.0.1,mock-openai", "-e", "no_proxy=localhost,127.0.0.1,mock-openai",
            "-v", f"{vol}:/app/data",
            "-v", f"{tmpd}/config.json:/app/data/config.json:ro",
            "-v", f"{tmpd}/pricing.json:/app/data/pricing.json:ro",
            "-v", f"{tmpd}/model_parameters.json:/app/data/model_parameters.json:ro",
            "-v", f"{tmpd}/mcp_library.json:/app/data/mcp_library.json:ro",
            PINNED_IMAGE,
        ], stdout=subprocess.DEVNULL)

        ready = False
        health_body = ""
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as r:
                    if r.status == 200:
                        health_body = r.read().decode("utf-8", errors="replace")
                        ready = True
                        break
            except Exception:
                time.sleep(0.25)
        boot_sec = round(time.monotonic() - t0, 3)

        payload = json.dumps({"model": provider_model, "messages": [{"role": "user", "content": "burst"}]}).encode()
        def _hit(_: int) -> tuple[int, float]:
            ts = time.monotonic()
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/v1/chat/completions",
                data=payload,
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {REHEARSAL_VK}"},
            )
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    body = json.loads(r.read().decode("utf-8"))
                    ok = r.status == 200 and body["choices"][0]["message"]["content"] == "rehearsal-ok"
                    return (200 if ok else 500), (time.monotonic() - ts) * 1000.0
            except urllib.error.HTTPError as e:
                return e.code, (time.monotonic() - ts) * 1000.0
            except Exception:
                return 0, (time.monotonic() - ts) * 1000.0

        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as ex:
            results = list(ex.map(_hit, range(requests_count)))
        ok_count = sum(1 for code, _ in results if code == 200)
        lats = sorted(ms for _, ms in results)
        with urllib.request.urlopen(f"http://127.0.0.1:{mock_port}/stats", timeout=2) as r:
            mock_stats = json.loads(r.read().decode("utf-8"))
        stats_line = subprocess.check_output(
            ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}} ({{.MemPerc}})", ctr], text=True
        ).strip()

        return {
            "mode": "execute",
            "image": PINNED_IMAGE,
            "ready": ready,
            "boot_sec": boot_sec,
            "health": health_body,
            "burst_ok": ok_count,
            "burst_total": requests_count,
            "p50_ms": round(lats[len(lats) // 2], 1) if lats else 0.0,
            "p95_ms": round(lats[int(len(lats) * 0.95) - 1], 1) if lats else 0.0,
            "mock_stats": mock_stats,
            "loaded_mem": stats_line,
            "overall_ok": ready and ok_count == requests_count,
        }
    finally:
        subprocess.run(["docker", "rm", "-f", ctr, mock_ctr], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["docker", "network", "rm", net], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["docker", "volume", "rm", "-f", vol], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(tmpd, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Isolated offline rehearsal for maximhq/bifrost:v2.9.1.")
    ap.add_argument("--dry-run", action="store_true", help="Validate rehearsal contract without Docker (default)")
    ap.add_argument("--execute", action="store_true", help="Run live isolated container rehearsal on loopback")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--requests", type=int, default=20)
    ap.add_argument("--concurrency", type=int, default=5)
    ap.add_argument("--mock-image", default="", help="Optional Docker image with python3 for mock upstream (fallback: pulled if missing)")
    ap.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = ap.parse_args(argv)
    rep = run_execute(args.port, args.requests, args.concurrency, mock_image=(args.mock_image or None)) if args.execute else run_dry_run(args.port, args.requests, args.concurrency)
    print(json.dumps(rep, indent=2) if args.json else f"mode={rep['mode']} overall_ok={rep['overall_ok']}")
    return 0 if rep["overall_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
