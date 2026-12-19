#!/usr/bin/env python3
"""Post-cutover 4-layer E2E verification suite for the 2026-12-16 roxira-ci cutover.

Safety invariants:
  1. Defaults strictly to --dry-run (makes ZERO live HTTP/Qdrant/eval requests unless --live is passed).
  2. Never prints or serializes API keys, master keys, tokens, or credentials in stdout, stderr, or JSON.
  3. Generates a collision-free timestamped DST collection name (iran_laws_v8h_YYYYMMDD_HHMM) so
     build_v8_hybrid.py never fails-closed on repeated runs.
  4. Supports --limit N (e.g. 20 for fast post-cutover smoke, 200 for full gate) and explicitly reports
     post_answer_verifier pass rate (blocked repealed/ghost citations).
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Sequence

ROOT = pathlib.Path(__file__).resolve().parents[3]
DEFAULT_ENV_FILE = pathlib.Path("/opt/roxira_platform/.env")
DEFAULT_DATASET = ROOT / "data" / "eval" / "legal_rag_dev_200.jsonl"
DEFAULT_EVAL_SCRIPT = ROOT / "scripts" / "eval" / "eval_gates.py"

REQUIRED_KEYPOOL_GROUPS: tuple[str, ...] = ("zai", "runcrate", "zai-vision", "private")
GROQ_SLOT_NAMES: tuple[str, ...] = (
    "GROQ_API_KEY",
    "GROQ_API_KEY_2",
    "GROQ_API_KEY_3",
    "GROQ_API_KEY_4",
    "GROQ_API_KEY_5",
    "GROQ_API_KEY_6",
    "GROQ_API_KEY_7",
    "GROQ_API_KEY_8",
)
ASSEMBLYAI_SINGLE_SLOTS: tuple[str, ...] = (
    "ASSEMBLYAI_API_KEY",
    "ASSEMBLYAI_API_KEY_2",
    "ASSEMBLYAI_API_KEY_3",
    "ASSEMBLYAI_API_KEY_4",
    "ASSEMBLYAI_API_KEY_5",
)


@dataclass
class LayerResult:
    layer: str
    status: str  # "PLANNED" | "PASS" | "WARN" | "FAIL"
    summary: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class VerifyConfig:
    repo_root: pathlib.Path = ROOT
    env_file: pathlib.Path = DEFAULT_ENV_FILE
    keypool_base_url: str = "http://127.0.0.1:4000"
    voice_health_url: str = "http://127.0.0.1:7880"
    qdrant_url: str = "http://127.0.0.1:6333"
    base_collection: str = "iran_laws_v6"
    dst_prefix: str = "iran_laws_v8h"
    dataset_path: pathlib.Path = DEFAULT_DATASET
    eval_script: pathlib.Path = DEFAULT_EVAL_SCRIPT
    eval_subcommand: str = "pr-gate"
    min_recall: float = 0.0
    limit: int = 20


HttpGetFn = Callable[[str, Mapping[str, str]], tuple[int, str]]
CmdRunnerFn = Callable[[Sequence[str], pathlib.Path | None], tuple[int, str]]


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def default_http_get(url: str, headers: Mapping[str, str]) -> tuple[int, str]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, headers=dict(headers), method="GET")
    try:
        with opener.open(req, timeout=10) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read().decode("utf-8", errors="replace")
            return status, body
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        return int(exc.code), body
    except Exception as exc:  # noqa: BLE001
        return 0, f"{type(exc).__name__}"


def default_cmd_runner(cmd: Sequence[str], cwd: pathlib.Path | None = None) -> tuple[int, str]:
    proc = subprocess.run(
        list(cmd),
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        check=False,
    )
    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    return proc.returncode, "\n".join(p for p in (out, err) if p)


def _parse_env_file(env_file: pathlib.Path) -> dict[str, str]:
    """Read KEY=VALUE pairs from env_file without ever logging values."""
    if not env_file.is_file():
        return {}
    out: dict[str, str] = {}
    for raw in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and v:
            out[k] = v
    return out


def _merged_env(env_file: pathlib.Path, process_env: Mapping[str, str]) -> dict[str, str]:
    merged = _parse_env_file(env_file)
    for k, v in process_env.items():
        if v:
            merged[k] = v
    return merged


def build_safe_dst_collection(
    prefix: str,
    existing_collections: Sequence[str],
    now: datetime,
) -> str:
    """Return a timestamped DST collection name guaranteed not to collide with existing collections."""
    base = f"{prefix}_{now.strftime('%Y%m%d_%H%M')}"
    existing = set(existing_collections)
    if base not in existing:
        return base
    with_sec = f"{prefix}_{now.strftime('%Y%m%d_%H%M%S')}"
    if with_sec not in existing:
        return with_sec
    idx = 2
    while f"{with_sec}_{idx}" in existing:
        idx += 1
    return f"{with_sec}_{idx}"


def _verify_layer1_keypool(
    cfg: VerifyConfig,
    env_map: Mapping[str, str],
    *,
    live: bool,
    http_get: HttpGetFn,
) -> LayerResult:
    base = cfg.keypool_base_url.rstrip("/")
    health_url = f"{base}/health/liveliness"
    models_url = f"{base}/v1/models"
    has_master = bool(env_map.get("KEYPOOL_MASTER_KEY"))

    if not live:
        return LayerResult(
            layer="layer1_keypool",
            status="PLANNED",
            summary=f"Dry-run: would probe {health_url} and verify groups {', '.join(REQUIRED_KEYPOOL_GROUPS)}.",
            details={
                "health_url": health_url,
                "models_url": models_url,
                "required_groups": list(REQUIRED_KEYPOOL_GROUPS),
                "master_key_present": has_master,
            },
        )

    h_code, _ = http_get(health_url, {})
    if not (200 <= h_code < 300):
        return LayerResult(
            layer="layer1_keypool",
            status="FAIL",
            summary=f"KeyPool liveliness probe failed (HTTP {h_code}).",
            details={"health_http": h_code, "required_groups": list(REQUIRED_KEYPOOL_GROUPS)},
        )

    headers: dict[str, str] = {}
    if has_master:
        headers["Authorization"] = f"Bearer {env_map['KEYPOOL_MASTER_KEY']}"
    m_code, m_body = http_get(models_url, headers)
    if not (200 <= m_code < 300):
        return LayerResult(
            layer="layer1_keypool",
            status="FAIL",
            summary=f"KeyPool /v1/models probe failed (HTTP {m_code}).",
            details={"health_http": h_code, "models_http": m_code},
        )

    try:
        payload = json.loads(m_body)
    except json.JSONDecodeError:
        return LayerResult(
            layer="layer1_keypool",
            status="FAIL",
            summary="KeyPool /v1/models returned invalid JSON.",
            details={"health_http": h_code, "models_http": m_code},
        )

    items = payload.get("data") if isinstance(payload, dict) else []
    model_ids = sorted({str(item.get("id", "")).strip() for item in (items or []) if isinstance(item, dict) and item.get("id")})
    present_groups = [g for g in REQUIRED_KEYPOOL_GROUPS if any(mid == g or mid.startswith(f"{g}/") or mid.startswith(f"{g}-") for mid in model_ids)]
    missing_groups = [g for g in REQUIRED_KEYPOOL_GROUPS if g not in present_groups]

    ok = len(missing_groups) == 0
    return LayerResult(
        layer="layer1_keypool",
        status="PASS" if ok else "FAIL",
        summary=(
            f"KeyPool healthy (HTTP {h_code}); all {len(REQUIRED_KEYPOOL_GROUPS)} required groups available."
            if ok
            else f"KeyPool healthy (HTTP {h_code}) but missing groups: {', '.join(missing_groups)}."
        ),
        details={
            "health_http": h_code,
            "models_http": m_code,
            "model_count": len(model_ids),
            "present_groups": present_groups,
            "missing_groups": missing_groups,
        },
    )


def _verify_layer2_voice(
    cfg: VerifyConfig,
    env_map: Mapping[str, str],
    *,
    live: bool,
    http_get: HttpGetFn,
) -> LayerResult:
    groq_active = [name for name in GROQ_SLOT_NAMES if env_map.get(name)]
    aai_csv_count = len([s.strip() for s in env_map.get("ASSEMBLYAI_API_KEYS", "").split(",") if s.strip()])
    aai_single_names = [name for name in ASSEMBLYAI_SINGLE_SLOTS if env_map.get(name)]
    aai_active_count = min(len(ASSEMBLYAI_SINGLE_SLOTS), max(aai_csv_count, len(aai_single_names)))
    aai_slot_names = (
        ["ASSEMBLYAI_API_KEYS"] if aai_csv_count > 0 else []
    ) + aai_single_names

    details = {
        "voice_health_url": cfg.voice_health_url,
        "groq_active_count": len(groq_active),
        "groq_max_slots": len(GROQ_SLOT_NAMES),
        "groq_active_slots": groq_active,
        "assemblyai_active_count": aai_active_count,
        "assemblyai_max_slots": len(ASSEMBLYAI_SINGLE_SLOTS),
        "assemblyai_active_slots": aai_slot_names,
    }

    if not live:
        return LayerResult(
            layer="layer2_voice_phone_agent",
            status="PLANNED",
            summary=(
                f"Dry-run: detected {len(groq_active)}/{len(GROQ_SLOT_NAMES)} Groq slots and "
                f"{aai_active_count}/{len(ASSEMBLYAI_SINGLE_SLOTS)} AssemblyAI slots; would probe {cfg.voice_health_url}."
            ),
            details=details,
        )

    code, _ = http_get(cfg.voice_health_url, {})
    details["health_http"] = code
    healthy = 200 <= code < 400
    has_keys = len(groq_active) > 0 and aai_active_count > 0
    if healthy and has_keys:
        status = "PASS"
        summary = (
            f"voice_phone_agent reachable (HTTP {code}); "
            f"Groq={len(groq_active)}/{len(GROQ_SLOT_NAMES)}, AssemblyAI={aai_active_count}/{len(ASSEMBLYAI_SINGLE_SLOTS)}."
        )
    elif not healthy:
        status = "FAIL"
        summary = f"voice_phone_agent local health probe failed (HTTP {code})."
    else:
        status = "FAIL"
        summary = (
            f"voice_phone_agent reachable (HTTP {code}) but missing STT key slots "
            f"(Groq={len(groq_active)}, AssemblyAI={aai_active_count})."
        )
    return LayerResult(layer="layer2_voice_phone_agent", status=status, summary=summary, details=details)


def _verify_layer3_qdrant(
    cfg: VerifyConfig,
    *,
    live: bool,
    now: datetime,
    http_get: HttpGetFn,
) -> LayerResult:
    q_url = cfg.qdrant_url.rstrip("/")
    collections_url = f"{q_url}/collections"

    if not live:
        safe_dst = build_safe_dst_collection(cfg.dst_prefix, (), now)
        cmd = f"SRC={cfg.base_collection} DST={safe_dst} QDRANT_URL={q_url} bash scripts/legal/run_v8h_gate.sh"
        return LayerResult(
            layer="layer3_qdrant_retrieval",
            status="PLANNED",
            summary=f"Dry-run: would check {cfg.base_collection} on {q_url}; safe timestamped DST={safe_dst}.",
            details={
                "qdrant_url": q_url,
                "base_collection": cfg.base_collection,
                "safe_dst_collection": safe_dst,
                "suggested_command": cmd,
            },
        )

    code, body = http_get(collections_url, {})
    if not (200 <= code < 300):
        return LayerResult(
            layer="layer3_qdrant_retrieval",
            status="FAIL",
            summary=f"Qdrant /collections probe failed (HTTP {code}).",
            details={"qdrant_url": q_url, "http_status": code},
        )

    try:
        data = json.loads(body)
        cols = [str(c.get("name", "")) for c in ((data.get("result") or {}).get("collections") or []) if isinstance(c, dict)]
    except (json.JSONDecodeError, AttributeError):
        return LayerResult(
            layer="layer3_qdrant_retrieval",
            status="FAIL",
            summary="Qdrant /collections returned invalid JSON.",
            details={"qdrant_url": q_url, "http_status": code},
        )

    base_exists = cfg.base_collection in cols
    safe_dst = build_safe_dst_collection(cfg.dst_prefix, cols, now)
    cmd = f"SRC={cfg.base_collection} DST={safe_dst} QDRANT_URL={q_url} bash scripts/legal/run_v8h_gate.sh"
    return LayerResult(
        layer="layer3_qdrant_retrieval",
        status="PASS" if base_exists else "FAIL",
        summary=(
            f"Qdrant healthy; base collection '{cfg.base_collection}' present; safe DST='{safe_dst}'."
            if base_exists
            else f"Qdrant healthy but base collection '{cfg.base_collection}' is missing."
        ),
        details={
            "qdrant_url": q_url,
            "http_status": code,
            "base_collection": cfg.base_collection,
            "base_collection_exists": base_exists,
            "existing_collection_count": len(cols),
            "safe_dst_collection": safe_dst,
            "suggested_command": cmd,
        },
    )


def _count_jsonl_cases(path: pathlib.Path) -> int:
    if not path.is_file():
        return 0
    return sum(1 for ln in path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip())


def _extract_metrics_from_obj(obj: dict[str, Any]) -> dict[str, Any]:
    splits = obj.get("splits") if isinstance(obj.get("splits"), dict) else {}
    dev_split = splits.get("dev") if isinstance(splits.get("dev"), dict) else {}
    return {
        "post_answer_verifier_pass_rate": obj.get("post_answer_verifier_pass_rate", obj.get("verifier_pass_rate")),
        "blocked_repealed_or_ghost_citations": obj.get("blocked_repealed_or_ghost_citations", obj.get("blocked_citations")),
        "recall_at_5": obj.get("recall_at_5", dev_split.get("recall_at_5")),
        "llm_cost_usd": obj.get("llm_cost_usd"),
        "passed": obj.get("passed"),
        "evaluated_cases": obj.get("evaluated_cases", obj.get("total", dev_split.get("n"))),
        "passed_cases": obj.get("passed_cases", obj.get("passed_count", dev_split.get("hits_at_k"))),
    }


def _parse_verifier_metrics(raw_output: str) -> dict[str, Any]:
    """Extract eval_gates.py / verifier metrics from multi-line JSON, single-line JSON, or key=val output."""
    stripped = raw_output.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                return _extract_metrics_from_obj(obj)
        except json.JSONDecodeError:
            pass
    for line in reversed(raw_output.splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                obj = json.loads(s)
                if isinstance(obj, dict):
                    return _extract_metrics_from_obj(obj)
            except json.JSONDecodeError:
                pass
    m_rate = re.search(r"post_answer_verifier_pass_rate[=:]\s*([0-9.]+)", raw_output)
    m_blk = re.search(r"blocked_(?:repealed_or_ghost_)?citations[=:]\s*(\d+)", raw_output)
    return {
        "post_answer_verifier_pass_rate": float(m_rate.group(1)) if m_rate else None,
        "blocked_repealed_or_ghost_citations": int(m_blk.group(1)) if m_blk else None,
        "recall_at_5": None,
        "llm_cost_usd": None,
        "passed": None,
        "evaluated_cases": None,
        "passed_cases": None,
    }


def _build_manifest_from_jsonl(
    dataset_path: pathlib.Path,
    *,
    limit: int,
    corpus_snapshot: str,
    as_of_date: str,
) -> dict[str, Any]:
    """Convert a JSONL eval dataset into an R25 golden manifest for eval_gates.py."""
    cases: list[dict[str, Any]] = []
    for idx, raw in enumerate(dataset_path.read_text(encoding="utf-8", errors="replace").splitlines()):
        line = raw.strip()
        if not line:
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError(f"Expected JSON object on line {idx + 1} of {dataset_path}")
        raw_arts = row.get("expected_articles")
        if isinstance(raw_arts, list):
            expected_articles = [str(a).strip() for a in raw_arts if str(a).strip()]
        elif row.get("expected_article") is not None:
            expected_articles = [str(row["expected_article"]).strip()]
        else:
            expected_articles = []
        case_class = str(row.get("case_class") or ("exact_recall" if expected_articles else "out_of_scope"))
        case_obj: dict[str, Any] = {
            "id": str(row.get("id") or f"case-{idx + 1}"),
            "split": str(row.get("split") or "dev"),
            "question": str(row.get("question") or "").strip(),
            "case_class": case_class,
        }
        if row.get("expected_law"):
            case_obj["expected_law"] = str(row["expected_law"])
        if expected_articles:
            case_obj["expected_articles"] = expected_articles
        cases.append(case_obj)
        if len(cases) >= limit:
            break
    return {
        "schema_version": 1,
        "corpus_snapshot": corpus_snapshot,
        "as_of_date": as_of_date,
        "cases": cases,
    }


def _build_eval_cmd(
    eval_script: pathlib.Path,
    subcommand: str,
    manifest_path: pathlib.Path,
    *,
    min_recall: float = 0.0,
) -> list[str]:
    """Build a valid scripts/eval/eval_gates.py CLI invocation."""
    if subcommand == "validate":
        return [sys.executable, str(eval_script), "validate", "--manifest", str(manifest_path)]
    if subcommand == "pr-gate":
        return [
            sys.executable,
            str(eval_script),
            "pr-gate",
            "--manifest",
            str(manifest_path),
            "--top-k",
            "5",
            "--min-recall",
            str(min_recall),
        ]
    raise ValueError(f"Unsupported eval_gates.py subcommand: {subcommand!r} (expected 'validate' or 'pr-gate')")


def _verify_layer4_smartjudge_e2e(
    cfg: VerifyConfig,
    *,
    live: bool,
    now: datetime,
    cmd_runner: CmdRunnerFn,
) -> LayerResult:
    dataset_exists = cfg.dataset_path.is_file()
    total_cases = _count_jsonl_cases(cfg.dataset_path) if cfg.dataset_path.suffix.lower() == ".jsonl" else (1 if dataset_exists else 0)
    effective_limit = max(1, min(cfg.limit, total_cases)) if total_cases > 0 else cfg.limit
    planned_cmd = _build_eval_cmd(
        cfg.eval_script,
        cfg.eval_subcommand,
        cfg.dataset_path,
        min_recall=cfg.min_recall,
    )
    details: dict[str, Any] = {
        "dataset": str(cfg.dataset_path),
        "dataset_exists": dataset_exists,
        "total_cases_in_dataset": total_cases,
        "requested_limit": cfg.limit,
        "effective_limit": effective_limit,
        "eval_subcommand": cfg.eval_subcommand,
        "eval_script_exists": cfg.eval_script.is_file(),
        "eval_command_template": planned_cmd,
    }

    if not dataset_exists:
        return LayerResult(
            layer="layer4_smartjudge_e2e",
            status="FAIL",
            summary=f"SmartJudge eval dataset not found: {cfg.dataset_path}",
            details=details,
        )

    if not live:
        return LayerResult(
            layer="layer4_smartjudge_e2e",
            status="PLANNED",
            summary=(
                f"Dry-run: dataset ready ({total_cases} cases); would run eval_gates.py {cfg.eval_subcommand} "
                f"with limit={effective_limit} and report Recall@5 / verifier metrics."
            ),
            details=details,
        )

    if cfg.dataset_path.suffix.lower() == ".jsonl":
        try:
            manifest = _build_manifest_from_jsonl(
                cfg.dataset_path,
                limit=effective_limit,
                corpus_snapshot=f"{cfg.base_collection}@live",
                as_of_date=now.date().isoformat(),
            )
        except (ValueError, json.JSONDecodeError) as exc:
            return LayerResult(
                layer="layer4_smartjudge_e2e",
                status="FAIL",
                summary=f"SmartJudge eval dataset failed manifest conversion: {exc}",
                details=details,
            )
        with tempfile.TemporaryDirectory(prefix="roxira-eval-manifest-") as tmpdir:
            manifest_path = pathlib.Path(tmpdir) / "manifest.json"
            manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
            eval_cmd = _build_eval_cmd(
                cfg.eval_script,
                cfg.eval_subcommand,
                manifest_path,
                min_recall=cfg.min_recall,
            )
            details["manifest_case_count"] = len(manifest["cases"])
            rc, out = cmd_runner(eval_cmd, cfg.repo_root)
    else:
        eval_cmd = _build_eval_cmd(
            cfg.eval_script,
            cfg.eval_subcommand,
            cfg.dataset_path,
            min_recall=cfg.min_recall,
        )
        rc, out = cmd_runner(eval_cmd, cfg.repo_root)

    metrics = _parse_verifier_metrics(out)
    details.update(metrics)
    details["exit_code"] = rc

    pass_rate = metrics.get("post_answer_verifier_pass_rate")
    blocked = metrics.get("blocked_repealed_or_ghost_citations")
    recall_at_5 = metrics.get("recall_at_5")
    if rc == 0:
        return LayerResult(
            layer="layer4_smartjudge_e2e",
            status="PASS",
            summary=(
                f"SmartJudge eval_gates.py {cfg.eval_subcommand} passed (limit={effective_limit}, "
                f"recall_at_5={recall_at_5}, post_answer_verifier_pass_rate={pass_rate}, blocked_citations={blocked})."
            ),
            details=details,
        )
    return LayerResult(
        layer="layer4_smartjudge_e2e",
        status="FAIL",
        summary=(
            f"SmartJudge eval_gates.py {cfg.eval_subcommand} failed (exit {rc}, limit={effective_limit}, "
            f"recall_at_5={recall_at_5}, post_answer_verifier_pass_rate={pass_rate}, blocked_citations={blocked})."
        ),
        details=details,
    )


def run_verification(
    *,
    cfg: VerifyConfig,
    live: bool = False,
    now: datetime | None = None,
    process_env: Mapping[str, str] | None = None,
    http_get: HttpGetFn = default_http_get,
    cmd_runner: CmdRunnerFn = default_cmd_runner,
) -> dict[str, Any]:
    check_time = now if now is not None else utc_now()
    env_map = _merged_env(cfg.env_file, process_env if process_env is not None else os.environ)

    layers = [
        _verify_layer1_keypool(cfg, env_map, live=live, http_get=http_get),
        _verify_layer2_voice(cfg, env_map, live=live, http_get=http_get),
        _verify_layer3_qdrant(cfg, live=live, now=check_time, http_get=http_get),
        _verify_layer4_smartjudge_e2e(cfg, live=live, now=check_time, cmd_runner=cmd_runner),
    ]
    overall_ok = all(lr.status in ("PASS", "PLANNED", "WARN") for lr in layers)
    return {
        "mode": "live" if live else "dry-run",
        "checked_at_utc": check_time.isoformat().replace("+00:00", "Z"),
        "overall_ok": overall_ok,
        "layers": [asdict(lr) for lr in layers],
    }


def format_report(report: dict[str, Any]) -> str:
    lines = [
        f"=== Dec 16 Post-Cutover Verify ({report.get('mode', '?')}) ===",
        f"Checked at (UTC): {report.get('checked_at_utc', '?')}",
        "",
    ]
    for lr in report.get("layers") or []:
        lines.append(f"[{lr['status']:7s}] {lr['layer']}: {lr['summary']}")
    lines.append("")
    lines.append(f"OVERALL: {'PASS' if report.get('overall_ok') else 'FAIL'}")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="4-layer post-cutover E2E verifier for 2026-12-16 (defaults strictly to --dry-run)."
    )
    mode_grp = ap.add_mutually_exclusive_group()
    mode_grp.add_argument("--dry-run", action="store_true", help="Plan and validate locally without live requests (default)")
    mode_grp.add_argument("--live", action="store_true", help="Execute live probes against local KeyPool, voice, Qdrant, and E2E gate")

    ap.add_argument("--env-file", default=str(DEFAULT_ENV_FILE), help="Env file path (values are never printed)")
    ap.add_argument("--keypool-url", default="http://127.0.0.1:4000", help="KeyPool base URL")
    ap.add_argument("--voice-url", default="http://127.0.0.1:7880", help="voice_phone_agent local health URL")
    ap.add_argument("--qdrant-url", default="http://127.0.0.1:6333", help="Qdrant base URL")
    ap.add_argument("--base-collection", default="iran_laws_v6", help="Base Qdrant collection name")
    ap.add_argument("--dataset", default=str(DEFAULT_DATASET), help="SmartJudge JSONL eval dataset or R25 manifest JSON path")
    ap.add_argument("--eval-subcommand", choices=("validate", "pr-gate"), default="pr-gate", help="eval_gates.py subcommand")
    ap.add_argument("--min-recall", type=float, default=0.0, help="Minimum Recall@5 threshold for eval_gates.py pr-gate")
    ap.add_argument("--limit", type=int, default=20, help="Number of eval cases (e.g. 20 smoke, 200 full)")
    ap.add_argument("--json", action="store_true", help="Emit structured JSON report")
    args = ap.parse_args(argv)

    cfg = VerifyConfig(
        env_file=pathlib.Path(args.env_file),
        keypool_base_url=args.keypool_url,
        voice_health_url=args.voice_url,
        qdrant_url=args.qdrant_url,
        base_collection=args.base_collection,
        dataset_path=pathlib.Path(args.dataset),
        eval_subcommand=args.eval_subcommand,
        min_recall=args.min_recall,
        limit=args.limit,
    )
    report = run_verification(cfg=cfg, live=bool(args.live))
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(format_report(report))
    return 0 if report["overall_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
