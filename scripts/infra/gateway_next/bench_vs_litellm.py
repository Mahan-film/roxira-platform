#!/usr/bin/env python3
"""Zero-cost mock & post-cutover read-only benchmark: LiteLLM (:4000) vs Bifrost (:4010)."""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import pathlib
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from mock_openai_provider import MockOpenAIServer


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def container_mem_usage(container_name: str) -> str:
    proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", container_name],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else "unavailable"


def benchmark_endpoint(
    url: str,
    requests_count: int,
    concurrency: int,
    post_payload: bytes | None = None,
    timeout_s: float = 5.0,
) -> dict[str, Any]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    latencies: list[float] = []
    ok_count = 0
    error_count = 0

    def _one_call(_: int) -> tuple[bool, float]:
        t0 = time.perf_counter()
        headers = {"Content-Type": "application/json"} if post_payload is not None else {}
        req = urllib.request.Request(
            url, data=post_payload, headers=headers, method="POST" if post_payload is not None else "GET"
        )
        try:
            with opener.open(req, timeout=timeout_s) as resp:
                resp.read()
                ok = 200 <= resp.status < 300
        except (urllib.error.URLError, TimeoutError, OSError):
            ok = False
        return ok, (time.perf_counter() - t0) * 1000.0

    t_start = time.perf_counter()
    workers = max(1, min(concurrency, requests_count))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for ok, ms in pool.map(_one_call, range(requests_count)):
            latencies.append(ms)
            if ok:
                ok_count += 1
            else:
                error_count += 1
    total_s = max(1e-6, time.perf_counter() - t_start)

    return {
        "requests": requests_count,
        "concurrency": workers,
        "ok": ok_count,
        "errors": error_count,
        "error_rate": round(error_count / max(1, requests_count), 4),
        "rps": round(requests_count / total_s, 2),
        "p50_ms": round(statistics.median(latencies), 2) if latencies else 0.0,
        "p95_ms": _percentile(latencies, 95.0),
        "p99_ms": _percentile(latencies, 99.0),
        "mean_ms": round(statistics.fmean(latencies), 2) if latencies else 0.0,
        "total_duration_s": round(total_s, 3),
    }


def render_markdown_table(result: dict[str, Any]) -> str:
    lines = [
        "| Target | Mode | Requests | Concurrency | p50 (ms) | p95 (ms) | p99 (ms) | Throughput (req/s) | Error Rate | RSS |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    mode = result.get("mode", "live")
    for key in ("litellm", "bifrost", "mock_provider"):
        if key not in result:
            continue
        row = result[key]
        lines.append(
            f"| `{key}` | {mode} | {row['requests']} | {row['concurrency']} | "
            f"{row['p50_ms']:.2f} | {row['p95_ms']:.2f} | {row['p99_ms']:.2f} | "
            f"{row['rps']:.2f} | {row['error_rate'] * 100:.2f}% | {row.get('rss', 'n/a')} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Benchmark LiteLLM vs Bifrost (supports zero-cost --mock mode).")
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--litellm-url", default="http://127.0.0.1:4000/health/liveliness")
    ap.add_argument("--bifrost-url", default="http://127.0.0.1:4010/health")
    ap.add_argument("--requests", "--runs", dest="requests", type=int, default=100)
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--mock-latency-ms", type=float, default=1.0)
    ap.add_argument("--mock-fail-rate", type=float, default=0.0)
    ap.add_argument("--docker-rss", action="store_true")
    ap.add_argument("--format", choices=["json", "markdown", "both"], default="json")
    args = ap.parse_args(argv)

    if args.mock:
        payload = json.dumps({"model": "mock-fast", "messages": [{"role": "user", "content": "ping"}]}).encode("utf-8")
        with MockOpenAIServer("127.0.0.1", 0, args.mock_latency_ms, args.mock_fail_rate) as srv:
            stats = benchmark_endpoint(
                f"{srv.base_url}/v1/chat/completions", args.requests, args.concurrency, post_payload=payload
            )
            stats["rss"] = "n/a (loopback mock)"
            result: dict[str, Any] = {"mode": "mock", "mock_provider": stats}
    else:
        litellm_stats = benchmark_endpoint(args.litellm_url, args.requests, args.concurrency)
        bifrost_stats = benchmark_endpoint(args.bifrost_url, args.requests, args.concurrency)
        litellm_stats["rss"] = container_mem_usage("roxira_keypool") if args.docker_rss else "skipped"
        bifrost_stats["rss"] = container_mem_usage("roxira_bifrost_next") if args.docker_rss else "skipped"
        result = {"mode": "live", "litellm": litellm_stats, "bifrost": bifrost_stats}

    if args.format in ("json", "both"):
        print(json.dumps(result, indent=2))
    if args.format in ("markdown", "both"):
        if args.format == "both":
            print()
        print(render_markdown_table(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
