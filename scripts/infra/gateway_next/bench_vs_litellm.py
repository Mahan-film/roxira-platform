#!/usr/bin/env python3
"""Optional read-only post-cutover benchmark: LiteLLM (:4000) vs Bifrost (:4010) RSS & p50/p95 latency."""
from __future__ import annotations

import argparse
import json
import statistics
import subprocess
import time
import urllib.request


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def probe_latency(url: str, runs: int) -> dict[str, float]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    samples: list[float] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        with opener.open(url, timeout=5) as resp:
            resp.read()
        samples.append((time.perf_counter() - t0) * 1000.0)
    return {
        "p50_ms": round(statistics.median(samples), 2) if samples else 0.0,
        "p95_ms": _percentile(samples, 95.0),
    }


def container_mem_usage(container_name: str) -> str:
    proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", container_name],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 else "unavailable"


def main() -> int:
    ap = argparse.ArgumentParser(description="Compare LiteLLM vs Bifrost health latency and RSS memory.")
    ap.add_argument("--litellm-url", default="http://127.0.0.1:4000/health/liveliness")
    ap.add_argument("--bifrost-url", default="http://127.0.0.1:4010/health")
    ap.add_argument("--runs", type=int, default=20)
    args = ap.parse_args()

    result = {
        "litellm": {
            "rss": container_mem_usage("roxira_keypool"),
            **probe_latency(args.litellm_url, args.runs),
        },
        "bifrost": {
            "rss": container_mem_usage("roxira_bifrost_next"),
            **probe_latency(args.bifrost_url, args.runs),
        },
    }
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
