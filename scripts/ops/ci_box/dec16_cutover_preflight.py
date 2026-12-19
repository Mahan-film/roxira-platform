#!/usr/bin/env python3
"""Pre-cutover preflight validator for the 2026-12-16 roxira-ci cutover.

Read-only, zero-secret verification across 5 gates:
  1. Burn-in lock expiry (2026-12-16T14:07:26Z, testable via --now).
  2. sing-box config structure via scripts/ops/ci_box/proxy/singbox_config.py::shape()
     + loopback inbound contract via local_host/cutover_contract.py.
  3. Provider API key slot presence (ZAI, RUNCRATE, ASSEMBLYAI, GROQ) — names & counts ONLY.
  4. services/voice_phone_agent build readiness (dist/main.js freshness + clean git path).
  5. KeyPool dry-run render (zero secret leakage) + optional proxy URL syntax validation.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

ROOT = pathlib.Path(__file__).resolve().parents[3]
PROXY_DIR = ROOT / "scripts" / "ops" / "ci_box" / "proxy"
LOCAL_HOST_DIR = ROOT / "scripts" / "ops" / "ci_box" / "local_host"
KEY_POOL_DIR = ROOT / "scripts" / "infra" / "key_pool"

BURNIN_END_UTC = datetime(2026, 12, 16, 14, 7, 26, tzinfo=timezone.utc)

def _numbered_slots(prefix: str, count: int) -> tuple[str, ...]:
    return (prefix,) + tuple(f"{prefix}_{idx}" for idx in range(2, count + 1))


KEY_SLOT_GROUPS: dict[str, dict[str, Any]] = {
    "ZAI": {
        "slots": _numbered_slots("ZAI_API_KEY", 6),
        "csv_var": "ZAI_API_KEYS",
        "min_required": 1,
    },
    "RUNCRATE": {
        "slots": _numbered_slots("RUNCRATE_API_KEY", 6),
        "csv_var": "RUNCRATE_API_KEYS",
        "min_required": 1,
    },
    "ASSEMBLYAI": {
        "slots": _numbered_slots("ASSEMBLYAI_API_KEY", 5),
        "csv_var": "ASSEMBLYAI_API_KEYS",
        "min_required": 1,
    },
    "GROQ": {
        "slots": _numbered_slots("GROQ_API_KEY", 8),
        "csv_var": "GROQ_API_KEYS",
        "min_required": 1,
    },
}


def _load_module(name: str, path: pathlib.Path):
    parent = str(path.parent)
    if parent not in sys.path:
        sys.path.insert(0, parent)
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load module {name} from {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@dataclass
class GateResult:
    name: str
    status: str  # "PASS" | "WARN" | "FAIL"
    summary: str
    details: dict[str, Any] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return self.status in ("PASS", "WARN")


def parse_utc(raw: str | None) -> datetime:
    if not raw:
        return datetime.now(timezone.utc)
    dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def gate_burnin_lock(now: datetime, *, allow_pre_burnin: bool = False) -> GateResult:
    remaining_s = int((BURNIN_END_UTC - now).total_seconds())
    details = {
        "now_utc": now.isoformat().replace("+00:00", "Z"),
        "burnin_end_utc": BURNIN_END_UTC.isoformat().replace("+00:00", "Z"),
        "remaining_seconds": max(0, remaining_s),
    }
    if remaining_s <= 0:
        return GateResult("burnin_lock", "PASS", "72h burn-in lock has expired; cutover window is open.", details)
    hrs = remaining_s / 3600.0
    if allow_pre_burnin:
        return GateResult(
            "burnin_lock",
            "WARN",
            f"Burn-in lock still active ({hrs:.2f}h remaining); allowed only because --allow-pre-burnin was set.",
            details,
        )
    return GateResult(
        "burnin_lock",
        "FAIL",
        f"Burn-in lock active until 2026-12-16T14:07:26Z ({hrs:.2f}h remaining); live changes forbidden.",
        details,
    )


REQUIRED_SINGBOX_INBOUNDS: tuple[str, ...] = ("in-http", "in-socks", "probe-primary", "probe-hy2")
REQUIRED_SINGBOX_OUTBOUNDS: tuple[str, ...] = ("primary", "hy2", "direct")


def gate_singbox_config(config_path: pathlib.Path) -> GateResult:
    singbox_mod = _load_module("singbox_config", PROXY_DIR / "singbox_config.py")
    contract_mod = _load_module("cutover_contract", LOCAL_HOST_DIR / "cutover_contract.py")
    details: dict[str, Any] = {
        "config_path": str(config_path),
        "contract_components": sorted(contract_mod.GOLDEN_CONTRACT.keys()),
    }
    if not config_path.is_file():
        return GateResult("singbox_config", "FAIL", f"sing-box config not found: {config_path}", details)
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return GateResult("singbox_config", "FAIL", f"invalid sing-box JSON: {type(exc).__name__}", details)
    if not isinstance(data, dict):
        return GateResult("singbox_config", "FAIL", "sing-box config root must be a JSON object", details)

    issues: list[str] = []
    try:
        shape_lines = singbox_mod.shape(data)
    except Exception as exc:  # noqa: BLE001
        return GateResult("singbox_config", "FAIL", f"singbox_config.shape() failed: {type(exc).__name__}", details)
    details["shape_summary"] = shape_lines
    if not shape_lines:
        issues.append("singbox_config.shape() returned no inbounds or outbounds")

    inbounds = [ib for ib in (data.get("inbounds") or []) if isinstance(ib, dict)]
    outbounds = [ob for ob in (data.get("outbounds") or []) if isinstance(ob, dict)]
    inbound_tags = {str(ib.get("tag", "")) for ib in inbounds}
    outbound_tags = {str(ob.get("tag", "")) for ob in outbounds}
    outbound_types = {str(ob.get("type", "")) for ob in outbounds}

    missing_ib = [t for t in REQUIRED_SINGBOX_INBOUNDS if t not in inbound_tags]
    missing_ob = [t for t in REQUIRED_SINGBOX_OUTBOUNDS if t not in outbound_tags]
    if missing_ib:
        issues.append(f"missing required inbounds: {', '.join(missing_ib)}")
    if missing_ob:
        issues.append(f"missing required outbounds: {', '.join(missing_ob)}")
    if "urltest" not in outbound_types:
        issues.append("missing urltest outbound group")

    inbound_map: dict[str, str] = {}
    for idx, ib in enumerate(inbounds):
        listen = str(ib.get("listen") or "")
        inbound_map[f"inbound[{idx}].listen"] = listen
        if listen != "127.0.0.1":
            issues.append(f"inbound {ib.get('tag', idx)} must bind to 127.0.0.1 (got {listen!r})")

    clash_ctrl = str(((data.get("experimental") or {}).get("clash_api") or {}).get("external_controller") or "")
    if clash_ctrl:
        inbound_map["experimental.clash_api.external_controller"] = clash_ctrl
        if not clash_ctrl.startswith("127.0.0.1:"):
            issues.append(f"clash_api external_controller must bind to 127.0.0.1 (got {clash_ctrl!r})")

    ip_issues = contract_mod.assert_no_hardcoded_secrets_or_ips(inbound_map)
    issues.extend(ip_issues)
    details["issues"] = issues
    if issues:
        return GateResult(
            "singbox_config",
            "FAIL",
            f"sing-box validation failed with {len(issues)} issue(s).",
            details,
        )
    return GateResult(
        "singbox_config",
        "PASS",
        f"sing-box config passed shape() and loopback inbound checks ({len(inbounds)} inbounds, {len(outbounds)} outbounds).",
        details,
    )


def scan_env_key_presence(env_path: pathlib.Path) -> tuple[set[str], dict[str, int]]:
    """Scan env_path for non-empty key NAMES and CSV item counts; values are never stored or returned."""
    present_names: set[str] = set()
    csv_counts: dict[str, int] = {}
    csv_vars = {spec["csv_var"] for spec in KEY_SLOT_GROUPS.values()}
    if not env_path.is_file():
        return present_names, csv_counts
    for raw_line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, val = line.partition("=")
        name = name.removeprefix("export ").strip()
        val = val.strip().strip('"').strip("'")
        if not name or not val:
            continue
        present_names.add(name)
        if name in csv_vars:
            csv_counts[name] = len({part.strip() for part in val.split(",") if part.strip()})
    return present_names, csv_counts


def gate_api_key_slots(env_path: pathlib.Path, *, strict_all_slots: bool = False) -> GateResult:
    details: dict[str, Any] = {"env_file": str(env_path), "providers": {}}
    if not env_path.is_file():
        return GateResult("api_key_slots", "FAIL", f"env file not readable: {env_path}", details)

    present_names, csv_counts = scan_env_key_presence(env_path)
    missing_groups: list[str] = []
    for provider, spec in KEY_SLOT_GROUPS.items():
        slots: tuple[str, ...] = spec["slots"]
        csv_var: str = spec["csv_var"]
        present_slots = [s for s in slots if s in present_names]
        missing_slots = [s for s in slots if s not in present_names]
        csv_count = csv_counts.get(csv_var, 0)
        effective_count = max(len(present_slots), csv_count)
        min_req = len(slots) if strict_all_slots else int(spec["min_required"])
        ok = effective_count >= min_req
        if not ok:
            missing_groups.append(f"{provider}({effective_count}/{min_req})")
        details["providers"][provider] = {
            "present_count": effective_count,
            "expected_slots": len(slots),
            "present_slots": present_slots,
            "missing_slots": missing_slots,
            "csv_var_present": csv_var in present_names,
            "csv_count": csv_count,
            "ok": ok,
        }

    if missing_groups:
        return GateResult(
            "api_key_slots",
            "FAIL",
            f"missing required API key slots: {', '.join(missing_groups)}",
            details,
        )
    summary_parts = [f"{p}={d['present_count']}/{d['expected_slots']}" for p, d in details["providers"].items()]
    return GateResult("api_key_slots", "PASS", f"API key slots verified (names/counts only): {', '.join(summary_parts)}", details)


def gate_voice_phone_agent_build(repo_root: pathlib.Path, *, require_dist: bool = True) -> GateResult:
    svc_dir = repo_root / "services" / "voice_phone_agent"
    pkg_json = svc_dir / "package.json"
    stt_ts = svc_dir / "src" / "stt.ts"
    dist_main = svc_dir / "dist" / "main.js"
    details: dict[str, Any] = {
        "service_dir": str(svc_dir),
        "dist_exists": dist_main.is_file(),
        "dirty_files": [],
    }
    if not pkg_json.is_file() or not stt_ts.is_file():
        return GateResult("voice_phone_agent_build", "FAIL", "services/voice_phone_agent sources missing", details)

    # Check git cleanliness for services/voice_phone_agent if inside a git repo.
    if (repo_root / ".git").exists():
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "status", "--porcelain", "--", "services/voice_phone_agent"],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            dirty = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
            details["dirty_files"] = dirty
            if dirty:
                return GateResult(
                    "voice_phone_agent_build",
                    "FAIL",
                    f"services/voice_phone_agent has {len(dirty)} uncommitted change(s).",
                    details,
                )

    if not dist_main.is_file():
        status = "FAIL" if require_dist else "WARN"
        return GateResult(
            "voice_phone_agent_build",
            status,
            "dist/main.js not built yet (run: cd services/voice_phone_agent && npm run build).",
            details,
        )

    dist_mtime = dist_main.stat().st_mtime
    newest_src = max(
        (p.stat().st_mtime for p in (svc_dir / "src").glob("*.ts") if not p.name.endswith(".test.ts")),
        default=0.0,
    )
    details["dist_fresh"] = dist_mtime >= newest_src
    if dist_mtime < newest_src:
        status = "FAIL" if require_dist else "WARN"
        return GateResult(
            "voice_phone_agent_build",
            status,
            "dist/main.js is older than src/*.ts; rebuild required before cutover.",
            details,
        )
    return GateResult("voice_phone_agent_build", "PASS", "voice_phone_agent dist/main.js is built, fresh, and path is clean.", details)


def gate_keypool_render_and_proxy(
    env_path: pathlib.Path,
    *,
    pool_config_path: pathlib.Path | None = None,
    process_env: Mapping[str, str] | None = None,
) -> GateResult:
    kc = _load_module("keypool_config", KEY_POOL_DIR / "keypool_config.py")
    render_mod = _load_module("render_litellm", KEY_POOL_DIR / "render_litellm.py")
    proxy_mod = _load_module("proxy_env", KEY_POOL_DIR / "proxy_env.py")

    details: dict[str, Any] = {"env_file": str(env_path)}
    try:
        pool = kc.load_pool(pool_config_path)
    except Exception as exc:  # noqa: BLE001
        return GateResult("keypool_render_and_proxy", "FAIL", f"failed to load key_pool.yaml: {exc}", details)

    if not env_path.is_file():
        return GateResult("keypool_render_and_proxy", "FAIL", f"env file not readable: {env_path}", details)

    wanted = kc.all_key_names(pool)
    got_map = kc.parse_env_names(env_path, wanted)
    present_names = set(got_map.keys())
    master_var = pool.get("gateway", {}).get("master_key_env", "KEYPOOL_MASTER_KEY")
    details["master_key_present"] = master_var in present_names
    details["matched_pool_key_count"] = len(present_names)

    if master_var not in present_names:
        return GateResult(
            "keypool_render_and_proxy",
            "FAIL",
            f"missing {master_var} in {env_path}",
            details,
        )

    try:
        rendered = render_mod.render(pool, present_names)
    except Exception as exc:  # noqa: BLE001
        return GateResult("keypool_render_and_proxy", "FAIL", f"render_litellm failed: {exc}", details)

    rendered_str = json.dumps(rendered, ensure_ascii=False)
    leaked = [k for k, v in got_map.items() if len(v) >= 6 and v in rendered_str]
    model_count = len(rendered.get("model_list") or [])
    details["rendered_deployments"] = model_count
    if leaked:
        return GateResult(
            "keypool_render_and_proxy",
            "FAIL",
            f"secret leakage detected in rendered LiteLLM config for {len(leaked)} key(s)",
            details,
        )
    if model_count == 0:
        return GateResult("keypool_render_and_proxy", "FAIL", "rendered LiteLLM config has 0 deployments", details)

    try:
        pvars = proxy_mod.load_proxy_env_from_file(env_path, process_env)
    except ValueError as exc:
        return GateResult("keypool_render_and_proxy", "FAIL", f"proxy config invalid: {exc}", details)

    if pvars:
        no_proxy_hosts = set(pvars.get("NO_PROXY", "").split(","))
        missing_internal = [h for h in proxy_mod.MANDATORY_NO_PROXY_HOSTS if h not in no_proxy_hosts]
        details["proxy_mode"] = "enabled"
        details["proxy_vars_emitted"] = sorted(pvars.keys())
        if missing_internal:
            return GateResult(
                "keypool_render_and_proxy",
                "FAIL",
                f"mandatory NO_PROXY hosts missing: {', '.join(missing_internal)}",
                details,
            )
    else:
        details["proxy_mode"] = "direct"

    return GateResult(
        "keypool_render_and_proxy",
        "PASS",
        f"keypool dry-run rendered {model_count} deployments (0 secret leaks, proxy={details['proxy_mode']}).",
        details,
    )


def run_preflight(
    *,
    now: datetime,
    singbox_config: pathlib.Path,
    env_file: pathlib.Path,
    repo_root: pathlib.Path = ROOT,
    pool_config_path: pathlib.Path | None = None,
    allow_pre_burnin: bool = False,
    strict_all_slots: bool = False,
    require_dist: bool = True,
    process_env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    gates = [
        gate_burnin_lock(now, allow_pre_burnin=allow_pre_burnin),
        gate_singbox_config(singbox_config),
        gate_api_key_slots(env_file, strict_all_slots=strict_all_slots),
        gate_voice_phone_agent_build(repo_root, require_dist=require_dist),
        gate_keypool_render_and_proxy(env_file, pool_config_path=pool_config_path, process_env=process_env),
    ]
    overall_ok = all(g.ok for g in gates)
    return {
        "overall_ok": overall_ok,
        "checked_at_utc": now.isoformat().replace("+00:00", "Z"),
        "burnin_end_utc": BURNIN_END_UTC.isoformat().replace("+00:00", "Z"),
        "gates": [asdict(g) for g in gates],
    }


def format_report(report: dict[str, Any]) -> str:
    lines = [
        "=== Dec 16 Cutover Preflight ===",
        f"Checked at (UTC): {report['checked_at_utc']}",
        f"Burn-in ends:     {report['burnin_end_utc']}",
        "",
    ]
    for g in report["gates"]:
        lines.append(f"[{g['status']:4s}] {g['name']}: {g['summary']}")
    lines.append("")
    lines.append(f"OVERALL: {'PASS' if report['overall_ok'] else 'FAIL'}")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Dec 16 roxira-ci cutover preflight checks (read-only, zero-secret).")
    ap.add_argument("--now", default=None, help="Override current UTC timestamp (ISO-8601, e.g. 2026-12-16T14:08:00Z)")
    ap.add_argument("--allow-pre-burnin", action="store_true", help="Downgrade active burn-in lock from FAIL to WARN")
    ap.add_argument("--singbox-config", default="/etc/roxira-proxy/sing-box.json", help="Path to sing-box JSON config")
    ap.add_argument("--env-file", default="/opt/roxira_platform/.env", help="Path to env file (key NAMES only, never printed)")
    ap.add_argument("--pool-config", default=None, help="Optional override path to config/key_pool.yaml")
    ap.add_argument("--repo-root", default=str(ROOT), help="Repository root path")
    ap.add_argument("--strict-all-slots", action="store_true", help="Require every single slot of ZAI/RUNCRATE/ASSEMBLYAI/GROQ")
    ap.add_argument("--allow-unbuilt", action="store_true", help="Warn instead of fail if voice_phone_agent dist/main.js is missing")
    ap.add_argument("--json", action="store_true", help="Print structured JSON output")
    args = ap.parse_args(argv)

    report = run_preflight(
        now=parse_utc(args.now),
        singbox_config=pathlib.Path(args.singbox_config),
        env_file=pathlib.Path(args.env_file),
        repo_root=pathlib.Path(args.repo_root),
        pool_config_path=pathlib.Path(args.pool_config) if args.pool_config else None,
        allow_pre_burnin=args.allow_pre_burnin,
        strict_all_slots=args.strict_all_slots,
        require_dist=not args.allow_unbuilt,
        process_env=os.environ,
    )
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(format_report(report))
    return 0 if report["overall_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
