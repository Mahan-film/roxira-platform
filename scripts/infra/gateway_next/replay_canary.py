#!/usr/bin/env python3
"""Shadow/Canary Parity & Failover Matrix Replay Tool for Bifrost v2.9.1 Migration.

Defaults strictly to --dry-run / --mock on local loopback (zero internet calls, zero API spend).
Redacts all Authorization headers and provider API keys from reports and logs.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import pathlib
import re
import statistics
import sys
import time
import urllib.error
import urllib.request
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from mock_openai_provider import MockOpenAIServer

_SECRET_PATTERNS = (
    re.compile(r"(?i)(authorization\s*:\s*(?:bearer\s+)?)([^\s\"',}]+)"),
    re.compile(r"(?i)(bearer\s+)([^\s\"',}]+)"),
    re.compile(r"\b(?:sk-|gsk_|ghp_|github_pat_|AIza)[A-Za-z0-9_\-]{12,}\b"),
)


def redact_secrets(text: str) -> str:
    out = _SECRET_PATTERNS[0].sub(r"\1[REDACTED]", text)
    out = _SECRET_PATTERNS[1].sub(r"\1[REDACTED]", out)
    out = _SECRET_PATTERNS[2].sub("[REDACTED]", out)
    return out


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def extract_schema_signature(obj: Any) -> Any:
    """Extracts a deterministic structural type signature for JSON schema parity checks."""
    if isinstance(obj, dict):
        return {k: extract_schema_signature(v) for k, v in sorted(obj.items())}
    if isinstance(obj, list):
        return [extract_schema_signature(obj[0])] if obj else []
    return type(obj).__name__


def compare_response_schemas(primary_body: dict[str, Any], canary_body: dict[str, Any]) -> tuple[bool, list[str]]:
    sig_p = extract_schema_signature(primary_body)
    sig_c = extract_schema_signature(canary_body)
    if sig_p == sig_c:
        return True, []
    diffs: list[str] = []
    keys = sorted(set(sig_p.keys()) | set(sig_c.keys())) if isinstance(sig_p, dict) and isinstance(sig_c, dict) else []
    for k in keys:
        if k not in sig_p:
            diffs.append(f"extra_key_in_canary:{k}")
        elif k not in sig_c:
            diffs.append(f"missing_key_in_canary:{k}")
        elif sig_p[k] != sig_c[k]:
            diffs.append(f"type_mismatch:{k}")
    if not diffs:
        diffs.append("root_schema_mismatch")
    return False, diffs


def _post_chat(
    opener: urllib.request.OpenerDirector,
    url: str,
    payload: bytes,
    headers: dict[str, str],
    timeout_s: float,
) -> dict[str, Any]:
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    t0 = time.perf_counter()
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            body = json.loads(raw) if raw.strip() else {}
            return {"ok": 200 <= resp.status < 300, "status": resp.status, "ms": elapsed_ms, "body": body, "error": None}
    except urllib.error.HTTPError as err:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return {"ok": False, "status": err.code, "ms": elapsed_ms, "body": None, "error": f"HTTP {err.code}"}
    except (TimeoutError, OSError, urllib.error.URLError, json.JSONDecodeError) as exc:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return {"ok": False, "status": 0, "ms": elapsed_ms, "body": None, "error": type(exc).__name__}


def run_shadow_replay(
    primary_url: str,
    canary_url: str,
    *,
    requests_count: int = 100,
    concurrency: int = 8,
    timeout_s: float = 2.0,
    auth_header: str | None = None,
) -> dict[str, Any]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    payload = json.dumps(
        {"model": "mock-fast", "messages": [{"role": "user", "content": "shadow parity ping"}]}
    ).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if auth_header:
        headers["Authorization"] = auth_header

    p_lat: list[float] = []
    c_lat: list[float] = []
    p_ok = 0
    c_ok = 0
    schema_checked = 0
    schema_matched = 0
    sample_diffs: list[str] = []

    def _pair(_: int) -> tuple[dict[str, Any], dict[str, Any]]:
        rp = _post_chat(opener, primary_url, payload, headers, timeout_s)
        rc = _post_chat(opener, canary_url, payload, headers, timeout_s)
        return rp, rc

    t_start = time.perf_counter()
    workers = max(1, min(concurrency, requests_count))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for rp, rc in pool.map(_pair, range(requests_count)):
            p_lat.append(rp["ms"])
            c_lat.append(rc["ms"])
            if rp["ok"]:
                p_ok += 1
            if rc["ok"]:
                c_ok += 1
            if rp["ok"] and rc["ok"] and isinstance(rp["body"], dict) and isinstance(rc["body"], dict):
                schema_checked += 1
                same, diffs = compare_response_schemas(rp["body"], rc["body"])
                if same:
                    schema_matched += 1
                elif len(sample_diffs) < 5:
                    sample_diffs.extend(diffs[:3])

    total_s = max(1e-6, time.perf_counter() - t_start)
    parity_pct = round((schema_matched / schema_checked) * 100.0, 2) if schema_checked else 0.0
    return {
        "requests": requests_count,
        "concurrency": workers,
        "auth_redacted": bool(auth_header),
        "primary": {
            "ok": p_ok,
            "errors": requests_count - p_ok,
            "error_rate": round((requests_count - p_ok) / max(1, requests_count), 4),
            "p50_ms": round(statistics.median(p_lat), 2) if p_lat else 0.0,
            "p95_ms": _percentile(p_lat, 95.0),
            "p99_ms": _percentile(p_lat, 99.0),
            "rps": round(requests_count / total_s, 2),
        },
        "canary": {
            "ok": c_ok,
            "errors": requests_count - c_ok,
            "error_rate": round((requests_count - c_ok) / max(1, requests_count), 4),
            "p50_ms": round(statistics.median(c_lat), 2) if c_lat else 0.0,
            "p95_ms": _percentile(c_lat, 95.0),
            "p99_ms": _percentile(c_lat, 99.0),
            "rps": round(requests_count / total_s, 2),
        },
        "schema_parity": {
            "checked": schema_checked,
            "matched": schema_matched,
            "parity_pct": parity_pct,
            "sample_diffs": sample_diffs,
        },
        "total_duration_s": round(total_s, 3),
    }


def run_failover_matrix(requests_per_scenario: int = 12) -> list[dict[str, Any]]:
    """Tests Canary->Primary failover resilience against 429, 500, 503, and timeout faults on loopback."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    payload = json.dumps({"model": "mock-fast", "messages": [{"role": "user", "content": "failover"}]}).encode("utf-8")
    headers = {"Content-Type": "application/json"}

    scenarios = [
        {"name": "rate_limit_429", "fail_status": 429, "fail_rate": 0.5, "latency_ms": 0.0, "timeout_s": 1.0},
        {"name": "upstream_500", "fail_status": 500, "fail_rate": 0.5, "latency_ms": 0.0, "timeout_s": 1.0},
        {"name": "unavailable_503", "fail_status": 503, "fail_rate": 0.5, "latency_ms": 0.0, "timeout_s": 1.0},
        {"name": "canary_timeout", "fail_status": 500, "fail_rate": 0.0, "latency_ms": 180.0, "timeout_s": 0.05},
    ]

    results: list[dict[str, Any]] = []
    with MockOpenAIServer("127.0.0.1", 0, latency_ms=0.0, fail_rate=0.0) as primary:
        for sc in scenarios:
            with MockOpenAIServer(
                "127.0.0.1",
                0,
                latency_ms=sc["latency_ms"],
                fail_rate=sc["fail_rate"],
                fail_status=sc["fail_status"],
            ) as canary:
                faults_triggered = 0
                failovers_succeeded = 0
                for _ in range(requests_per_scenario):
                    rc = _post_chat(
                        opener, f"{canary.base_url}/v1/chat/completions", payload, headers, sc["timeout_s"]
                    )
                    if not rc["ok"]:
                        faults_triggered += 1
                        rp = _post_chat(
                            opener, f"{primary.base_url}/v1/chat/completions", payload, headers, 1.0
                        )
                        if rp["ok"]:
                            failovers_succeeded += 1
                recovery_pct = (
                    round((failovers_succeeded / faults_triggered) * 100.0, 2) if faults_triggered else 100.0
                )
                results.append(
                    {
                        "scenario": sc["name"],
                        "requests": requests_per_scenario,
                        "faults_triggered": faults_triggered,
                        "failovers_succeeded": failovers_succeeded,
                        "recovery_pct": recovery_pct,
                        "passed": faults_triggered > 0 and failovers_succeeded == faults_triggered,
                    }
                )
    return results


def render_markdown(report: dict[str, Any]) -> str:
    rep = report["replay"]
    lines = [
        "| Target | Requests | OK | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | RPS | Schema Parity |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        f"| `primary` | {rep['requests']} | {rep['primary']['ok']} | {rep['primary']['error_rate']*100:.2f}% | "
        f"{rep['primary']['p50_ms']:.2f} | {rep['primary']['p95_ms']:.2f} | {rep['primary']['p99_ms']:.2f} | "
        f"{rep['primary']['rps']:.2f} | baseline |",
        f"| `canary` | {rep['requests']} | {rep['canary']['ok']} | {rep['canary']['error_rate']*100:.2f}% | "
        f"{rep['canary']['p50_ms']:.2f} | {rep['canary']['p95_ms']:.2f} | {rep['canary']['p99_ms']:.2f} | "
        f"{rep['canary']['rps']:.2f} | {rep['schema_parity']['parity_pct']:.2f}% |",
    ]
    if report.get("failover_matrix"):
        lines += [
            "",
            "| Failover Scenario | Requests | Faults Triggered | Failovers Succeeded | Recovery | Passed |",
            "| --- | ---: | ---: | ---: | ---: | --- |",
        ]
        for row in report["failover_matrix"]:
            lines.append(
                f"| `{row['scenario']}` | {row['requests']} | {row['faults_triggered']} | "
                f"{row['failovers_succeeded']} | {row['recovery_pct']:.2f}% | `{row['passed']}` |"
            )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Shadow/Canary Parity & Failover Matrix Replay (strict --mock/--dry-run default).")
    ap.add_argument("--mock", action="store_true", help="Run against isolated loopback MockOpenAIServer pairs (default)")
    ap.add_argument("--live", action="store_true", help="Target explicit --primary-url and --canary-url instead of mock")
    ap.add_argument("--primary-url", default="http://127.0.0.1:4000/v1/chat/completions")
    ap.add_argument("--canary-url", default="http://127.0.0.1:4010/v1/chat/completions")
    ap.add_argument("--requests", type=int, default=100)
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--failover-matrix", action="store_true", help="Run 429/500/503/timeout failover matrix on loopback")
    ap.add_argument("--format", choices=["json", "markdown", "both"], default="json")
    args = ap.parse_args(argv)

    use_mock = not args.live
    if use_mock:
        with MockOpenAIServer("127.0.0.1", 0, latency_ms=0.0) as primary, MockOpenAIServer("127.0.0.1", 0, latency_ms=0.0) as canary:
            replay = run_shadow_replay(
                f"{primary.base_url}/v1/chat/completions",
                f"{canary.base_url}/v1/chat/completions",
                requests_count=args.requests,
                concurrency=args.concurrency,
            )
    else:
        replay = run_shadow_replay(
            args.primary_url, args.canary_url, requests_count=args.requests, concurrency=args.concurrency
        )

    matrix = run_failover_matrix() if (args.failover_matrix or use_mock) else []
    report: dict[str, Any] = {
        "mode": "mock-dry-run" if use_mock else "live-shadow",
        "replay": replay,
        "failover_matrix": matrix,
        "overall_ok": replay["schema_parity"]["parity_pct"] == 100.0 and all(r["passed"] for r in matrix),
    }

    safe_json = redact_secrets(json.dumps(report, indent=2))
    if args.format in ("json", "both"):
        print(safe_json)
    if args.format in ("markdown", "both"):
        if args.format == "both":
            print()
        print(redact_secrets(render_markdown(report)))
    return 0 if report["overall_ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
