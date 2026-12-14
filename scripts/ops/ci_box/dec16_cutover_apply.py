#!/usr/bin/env python3
"""Transactional, zero-secret cutover runner and rollback tool for 2026-12-16 roxira-ci cutover.

Safety invariants:
  1. Defaults strictly to --dry-run (no filesystem or service mutation unless --apply is given).
  2. Mandatory preflight gate via dec16_cutover_preflight.py: aborts non-zero if UTC time is
     before 2026-12-16T14:07:26Z OR if any of the 5 preflight gates fails.
  3. Zero bypass flags for the burn-in lock (no --force / --allow-pre-burnin / --skip-burnin).
  4. Never echoes credentials, proxy URLs, API keys, or clash secrets in stdout, stderr, JSON,
     or snapshot manifests.
  5. Automatic transactional rollback if any step or post-step health probe fails, plus explicit
     --rollback support from saved pre-cutover snapshots.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import secrets
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Sequence

ROOT = pathlib.Path(__file__).resolve().parents[3]
CI_BOX_DIR = ROOT / "scripts" / "ops" / "ci_box"
PROXY_DIR = CI_BOX_DIR / "proxy"
KEY_POOL_DIR = ROOT / "scripts" / "infra" / "key_pool"

BURNIN_END_UTC = datetime(2026, 12, 16, 14, 7, 26, tzinfo=timezone.utc)
EXPECTED_GROQ_SLOTS = 8
EXPECTED_ASSEMBLYAI_SLOTS = 5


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


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _atomic_write_bytes(path: pathlib.Path, data: bytes, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".cutover-tmp-")
    tmp_path = pathlib.Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _atomic_copy_file(src: pathlib.Path, dst: pathlib.Path, mode: int | None = None) -> None:
    raw = src.read_bytes()
    eff_mode = mode if mode is not None else (src.stat().st_mode & 0o777)
    _atomic_write_bytes(dst, raw, mode=eff_mode)


@dataclass
class StepOutcome:
    name: str
    status: str  # "PLANNED" | "APPLIED" | "ROLLED_BACK" | "FAILED" | "SKIPPED"
    summary: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class CutoverPaths:
    repo_root: pathlib.Path = ROOT
    singbox_config: pathlib.Path = pathlib.Path("/etc/roxira-proxy/sing-box.json")
    xray_config: pathlib.Path | None = None
    hy2_config: pathlib.Path | None = None
    direct_suffixes: pathlib.Path | None = None
    env_file: pathlib.Path = pathlib.Path("/opt/roxira_platform/.env")
    pool_config: pathlib.Path | None = None
    keypool_generated_dir: pathlib.Path | None = None
    snapshot_root: pathlib.Path = pathlib.Path("/var/tmp/roxira-dec16-snapshots")
    singbox_service: str = "roxira-singbox"
    previous_proxy_service: str = "roxira-singbox"
    voice_service: str = "roxira-voice-phone-agent"
    singbox_http_port: int = 10809
    singbox_socks_port: int = 10808
    singbox_probe_ports: tuple[int, int] = (10820, 10821)
    singbox_api_port: int = 9095
    keypool_health_url: str = "http://127.0.0.1:4000/health/liveliness"
    egress_probe_url: str = "https://www.gstatic.com/generate_204"
    voice_health_url: str = "http://127.0.0.1:7880"

    def resolved_keypool_gen_dir(self) -> pathlib.Path:
        if self.keypool_generated_dir is not None:
            return self.keypool_generated_dir
        return self.repo_root / "scripts" / "infra" / "key_pool" / "generated"


CommandRunner = Callable[[Sequence[str], pathlib.Path | None], tuple[int, str]]
ProbeFn = Callable[[str], tuple[bool, str]]


def default_command_runner(cmd: Sequence[str], cwd: pathlib.Path | None = None) -> tuple[int, str]:
    proc = subprocess.run(
        list(cmd),
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        check=False,
    )
    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    combined = "\n".join(part for part in (out, err) if part)
    return proc.returncode, combined[:400]


def make_default_probes(paths: CutoverPaths) -> dict[str, ProbeFn]:
    def _probe_egress(target_url: str) -> tuple[bool, str]:
        proxy_addr = f"http://127.0.0.1:{paths.singbox_http_port}"
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy_addr, "https": proxy_addr})
        )
        try:
            with opener.open(target_url, timeout=10) as resp:
                code = getattr(resp, "status", 200)
                return (200 <= code < 400), f"HTTP {code} via loopback proxy"
        except Exception as exc:  # noqa: BLE001
            return False, f"egress probe failed: {type(exc).__name__}"

    def _probe_direct(target_url: str) -> tuple[bool, str]:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(target_url, timeout=8) as resp:
                code = getattr(resp, "status", 200)
                return (200 <= code < 400), f"HTTP {code}"
        except Exception as exc:  # noqa: BLE001
            return False, f"local probe failed: {type(exc).__name__}"

    return {
        "egress": _probe_egress,
        "keypool": _probe_direct,
        "voice": _probe_direct,
    }


def _backup_file_to_snapshot(src: pathlib.Path, snap_dir: pathlib.Path, key: str, manifest: dict[str, Any]) -> None:
    files_meta = manifest.setdefault("files", {})
    if src.is_file():
        dst = snap_dir / "files" / f"{key}.bak"
        _atomic_copy_file(src, dst, mode=0o600)
        files_meta[key] = {
            "existed": True,
            "target": str(src),
            "backup": str(dst),
            "mode": oct(src.stat().st_mode & 0o777),
            "sha256": _sha256_file(src),
        }
    else:
        files_meta[key] = {
            "existed": False,
            "target": str(src),
            "backup": None,
            "mode": None,
            "sha256": None,
        }


def _restore_file_from_manifest(entry: dict[str, Any]) -> str:
    target = pathlib.Path(entry["target"])
    if entry.get("existed") and entry.get("backup"):
        bak = pathlib.Path(entry["backup"])
        if not bak.is_file():
            raise FileNotFoundError(f"snapshot backup missing: {bak}")
        mode = int(str(entry.get("mode") or "0o600"), 8)
        _atomic_copy_file(bak, target, mode=mode)
        return "restored"
    if target.exists():
        target.unlink()
        return "removed_newly_created"
    return "noop"


def _render_candidate_singbox(paths: CutoverPaths) -> tuple[dict[str, Any] | None, list[str]]:
    """Build candidate sing-box JSON via singbox_config.py::build() when source files are supplied."""
    singbox_mod = _load_module("singbox_config", PROXY_DIR / "singbox_config.py")
    if paths.xray_config is None and paths.hy2_config is None:
        return None, []
    if paths.xray_config is None or paths.hy2_config is None:
        raise ValueError("Both --xray-config and --hy2-config must be supplied together to render sing-box config.")
    xray = json.loads(paths.xray_config.read_text(encoding="utf-8"))
    hy2 = json.loads(paths.hy2_config.read_text(encoding="utf-8"))
    suffixes: list[str] = []
    if paths.direct_suffixes and paths.direct_suffixes.is_file():
        suffixes = [
            ln.strip()
            for ln in paths.direct_suffixes.read_text(encoding="utf-8").splitlines()
            if ln.strip() and not ln.strip().startswith("#")
        ]
    cfg = singbox_mod.build(
        xray,
        hy2,
        suffixes=suffixes,
        http_port=paths.singbox_http_port,
        socks_port=paths.singbox_socks_port,
        probe_ports=paths.singbox_probe_ports,
        api_port=paths.singbox_api_port,
        api_secret=secrets.token_hex(16),
    )
    return cfg, singbox_mod.shape(cfg)


def _render_keypool_artifacts(
    paths: CutoverPaths,
    process_env: Mapping[str, str],
) -> tuple[str, str, dict[str, Any]]:
    """Render LiteLLM YAML and mode-600 keypool.env contents in memory with zero secret logging."""
    import yaml

    kc = _load_module("keypool_config", KEY_POOL_DIR / "keypool_config.py")
    render_mod = _load_module("render_litellm", KEY_POOL_DIR / "render_litellm.py")
    proxy_mod = _load_module("proxy_env", KEY_POOL_DIR / "proxy_env.py")

    pool = kc.load_pool(paths.pool_config)
    wanted = kc.all_key_names(pool)
    got_map = kc.parse_env_names(paths.env_file, wanted)
    rendered = render_mod.render(pool, set(got_map.keys()))
    yaml_text = yaml.safe_dump(rendered, sort_keys=False, allow_unicode=True)

    leaked = [k for k, v in got_map.items() if len(v) >= 6 and v in yaml_text]
    if leaked:
        raise ValueError(f"refusing to write keypool config: secret value leaked for {len(leaked)} key(s)")

    pvars = proxy_mod.load_proxy_env_from_file(paths.env_file, process_env)
    env_lines = [f"{name}={val}\n" for name, val in got_map.items()]
    for name, val in pvars.items():
        env_lines.append(f"{name}={val}\n")

    meta = {
        "deployment_count": len(rendered.get("model_list") or []),
        "pool_key_count": len(got_map),
        "proxy_mode": "enabled" if pvars else "direct",
        "proxy_var_names": sorted(pvars.keys()),
    }
    return yaml_text, "".join(env_lines), meta


def rollback_snapshot(
    snapshot_dir: pathlib.Path,
    *,
    dry_run: bool = False,
    runner: CommandRunner = default_command_runner,
) -> dict[str, Any]:
    """Restore a saved pre-cutover snapshot cleanly."""
    manifest_path = snapshot_dir / "manifest.json"
    if not manifest_path.is_file():
        return {
            "mode": "rollback",
            "dry_run": dry_run,
            "overall_ok": False,
            "error": f"snapshot manifest not found: {manifest_path}",
            "steps": [],
        }

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    steps: list[StepOutcome] = []
    ok = True

    for key, entry in (manifest.get("files") or {}).items():
        if dry_run:
            action = "would_restore" if entry.get("existed") else "would_remove"
            steps.append(StepOutcome(f"restore_{key}", "PLANNED", f"{action} {entry['target']}"))
            continue
        try:
            action = _restore_file_from_manifest(entry)
            steps.append(StepOutcome(f"restore_{key}", "ROLLED_BACK", f"{action} {entry['target']}"))
        except Exception as exc:  # noqa: BLE001
            ok = False
            steps.append(StepOutcome(f"restore_{key}", "FAILED", f"restore failed: {type(exc).__name__}"))

    svc_actions = manifest.get("rollback_commands") or []
    for item in svc_actions:
        name = str(item.get("name") or "service_restore")
        cmd = list(item.get("cmd") or [])
        cwd = pathlib.Path(item["cwd"]) if item.get("cwd") else None
        if not cmd:
            continue
        if dry_run:
            steps.append(StepOutcome(name, "PLANNED", f"would run: {' '.join(cmd)}"))
            continue
        rc, _out = runner(cmd, cwd)
        if rc == 0:
            steps.append(StepOutcome(name, "ROLLED_BACK", f"succeeded: {' '.join(cmd)}"))
        else:
            ok = False
            steps.append(StepOutcome(name, "FAILED", f"exit {rc}: {' '.join(cmd)}"))

    return {
        "mode": "rollback",
        "dry_run": dry_run,
        "overall_ok": ok,
        "snapshot_dir": str(snapshot_dir),
        "steps": [asdict(s) for s in steps],
    }


def find_latest_snapshot(snapshot_root: pathlib.Path) -> pathlib.Path | None:
    if not snapshot_root.is_dir():
        return None
    candidates = sorted(
        (p for p in snapshot_root.iterdir() if p.is_dir() and (p / "manifest.json").is_file()),
        key=lambda p: p.name,
        reverse=True,
    )
    return candidates[0] if candidates else None


def run_cutover(
    *,
    paths: CutoverPaths,
    apply: bool = False,
    now: datetime | None = None,
    process_env: Mapping[str, str] | None = None,
    runner: CommandRunner = default_command_runner,
    probes: Mapping[str, ProbeFn] | None = None,
) -> dict[str, Any]:
    """Execute dry-run or transactional apply of the Dec 16 cutover."""
    pf = _load_module("dec16_cutover_preflight", CI_BOX_DIR / "dec16_cutover_preflight.py")
    check_time = now if now is not None else utc_now()
    proc_env = process_env if process_env is not None else os.environ
    active_probes = dict(make_default_probes(paths))
    if probes:
        active_probes.update(probes)

    report: dict[str, Any] = {
        "mode": "apply" if apply else "dry-run",
        "checked_at_utc": check_time.isoformat().replace("+00:00", "Z"),
        "burnin_end_utc": BURNIN_END_UTC.isoformat().replace("+00:00", "Z"),
        "overall_ok": False,
        "rolled_back": False,
        "snapshot_dir": None,
        "preflight": None,
        "steps": [],
    }

    # Hard burn-in lock enforcement (no bypass flag exists anywhere in this module)
    if check_time < BURNIN_END_UTC:
        remaining_s = int((BURNIN_END_UTC - check_time).total_seconds())
        report["error"] = (
            f"Burn-in lock active until 2026-12-16T14:07:26Z ({remaining_s}s remaining); "
            "cutover refused (no bypass permitted)."
        )
        return report

    # Render candidate sing-box config (in memory / private temp file) if source files were provided
    candidate_sb_cfg: dict[str, Any] | None = None
    candidate_sb_shape: list[str] = []
    temp_dir = pathlib.Path(tempfile.mkdtemp(prefix="roxira-cutover-stage-"))
    try:
        try:
            candidate_sb_cfg, candidate_sb_shape = _render_candidate_singbox(paths)
        except Exception as exc:  # noqa: BLE001
            report["error"] = f"sing-box render failed: {type(exc).__name__}"
            return report

        preflight_sb_path = paths.singbox_config
        if candidate_sb_cfg is not None:
            preflight_sb_path = temp_dir / "sing-box.candidate.json"
            _atomic_write_bytes(
                preflight_sb_path,
                (json.dumps(candidate_sb_cfg, indent=1) + "\n").encode("utf-8"),
                mode=0o600,
            )

        # Mandatory preflight entry gate (allow_pre_burnin is hardcoded False)
        preflight_res = pf.run_preflight(
            now=check_time,
            singbox_config=preflight_sb_path,
            env_file=paths.env_file,
            repo_root=paths.repo_root,
            pool_config_path=paths.pool_config,
            allow_pre_burnin=False,
            strict_all_slots=False,
            require_dist=True,
            process_env=proc_env,
        )
        report["preflight"] = preflight_res
        if not preflight_res["overall_ok"]:
            failed_gates = [g["name"] for g in preflight_res["gates"] if not g["status"] in ("PASS", "WARN")]
            report["error"] = f"Preflight gate failed ({', '.join(failed_gates)}); cutover aborted."
            return report

        # Pre-render KeyPool artifacts in memory to guarantee syntax & zero leakage before touching disk
        try:
            kp_yaml_text, kp_env_text, kp_meta = _render_keypool_artifacts(paths, proc_env)
        except Exception as exc:  # noqa: BLE001
            report["error"] = f"KeyPool artifact render failed: {exc}"
            return report

        # Inspect voice_phone_agent key slot counts (names/counts only, zero values)
        key_gate = next(g for g in preflight_res["gates"] if g["name"] == "api_key_slots")
        providers_meta = key_gate["details"]["providers"]
        groq_cnt = int(providers_meta["GROQ"]["present_count"])
        aai_cnt = int(providers_meta["ASSEMBLYAI"]["present_count"])
        voice_slot_summary = {
            "groq_keys": f"{groq_cnt}/{EXPECTED_GROQ_SLOTS}",
            "assemblyai_keys": f"{aai_cnt}/{EXPECTED_ASSEMBLYAI_SLOTS}",
        }

        if not apply:
            report["steps"] = [
                asdict(StepOutcome(
                    "singbox_cutover",
                    "PLANNED",
                    f"Dry-run: validated sing-box config ({len(candidate_sb_shape) or 'existing'} structure entries); would snapshot & reload {paths.singbox_service}.",
                    {"target": str(paths.singbox_config), "rendered_from_sources": candidate_sb_cfg is not None},
                )),
                asdict(StepOutcome(
                    "keypool_cutover",
                    "PLANNED",
                    f"Dry-run: rendered {kp_meta['deployment_count']} deployments (proxy={kp_meta['proxy_mode']}, 0 leaks); would write mode-600 keypool.env & start container.",
                    kp_meta,
                )),
                asdict(StepOutcome(
                    "voice_phone_agent_cutover",
                    "PLANNED",
                    f"Dry-run: verified voice key slots (GROQ={voice_slot_summary['groq_keys']}, ASSEMBLYAI={voice_slot_summary['assemblyai_keys']}); would rebuild & probe {paths.voice_service}.",
                    voice_slot_summary,
                )),
            ]
            report["overall_ok"] = True
            return report

        # === TRANSACTIONAL APPLY ===
        cutover_id = check_time.strftime("%Y%m%dT%H%M%SZ") + f"-{os.getpid()}"
        snap_dir = paths.snapshot_root / cutover_id
        (snap_dir / "files").mkdir(parents=True, exist_ok=True)
        os.chmod(snap_dir, 0o700)
        report["snapshot_dir"] = str(snap_dir)

        kp_gen_dir = paths.resolved_keypool_gen_dir()
        kp_env_target = kp_gen_dir / "keypool.env"
        kp_yaml_target = kp_gen_dir / "config.yaml"
        kp_compose = paths.repo_root / "scripts" / "infra" / "key_pool" / "docker-compose.keypool.yml"
        voice_dir = paths.repo_root / "services" / "voice_phone_agent"

        manifest: dict[str, Any] = {
            "cutover_id": cutover_id,
            "created_at_utc": report["checked_at_utc"],
            "files": {},
            "rollback_commands": [],
        }

        def _save_manifest() -> None:
            _atomic_write_bytes(
                snap_dir / "manifest.json",
                (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8"),
                mode=0o600,
            )

        steps: list[StepOutcome] = []

        def _abort_with_rollback(failed_step: StepOutcome) -> dict[str, Any]:
            steps.append(failed_step)
            _save_manifest()
            rb = rollback_snapshot(snap_dir, dry_run=False, runner=runner)
            report["steps"] = [asdict(s) for s in steps]
            report["rolled_back"] = True
            report["rollback_result"] = rb
            report["overall_ok"] = False
            report["error"] = f"{failed_step.name} failed ({failed_step.summary}); automatic rollback executed."
            return report

        # Step A: sing-box config swap + service reload + egress probe
        _backup_file_to_snapshot(paths.singbox_config, snap_dir, "singbox_config", manifest)
        manifest["rollback_commands"].insert(
            0, {"name": "restart_previous_proxy", "cmd": ["systemctl", "restart", paths.previous_proxy_service], "cwd": None}
        )
        _save_manifest()

        if candidate_sb_cfg is not None:
            _atomic_write_bytes(
                paths.singbox_config,
                (json.dumps(candidate_sb_cfg, indent=1) + "\n").encode("utf-8"),
                mode=0o640,
            )
        rc, _ = runner(["systemctl", "restart", paths.singbox_service], None)
        if rc != 0:
            return _abort_with_rollback(StepOutcome("singbox_cutover", "FAILED", f"systemctl restart {paths.singbox_service} exited {rc}"))

        egress_ok, egress_msg = active_probes["egress"](paths.egress_probe_url)
        if not egress_ok:
            return _abort_with_rollback(StepOutcome("singbox_cutover", "FAILED", f"egress health probe failed: {egress_msg}"))
        steps.append(StepOutcome("singbox_cutover", "APPLIED", f"sing-box reloaded and egress probe passed ({egress_msg})."))

        # Step B: KeyPool generated/keypool.env (mode 0600) + config.yaml + container up + health probe
        _backup_file_to_snapshot(kp_env_target, snap_dir, "keypool_env", manifest)
        _backup_file_to_snapshot(kp_yaml_target, snap_dir, "keypool_yaml", manifest)
        manifest["rollback_commands"].insert(
            0,
            {
                "name": "restart_keypool_previous",
                "cmd": ["docker", "compose", "-f", str(kp_compose), "up", "-d", "--force-recreate"],
                "cwd": str(kp_compose.parent),
            },
        )
        _save_manifest()

        kp_gen_dir.mkdir(parents=True, exist_ok=True)
        _atomic_write_bytes(kp_yaml_target, kp_yaml_text.encode("utf-8"), mode=0o640)
        _atomic_write_bytes(kp_env_target, kp_env_text.encode("utf-8"), mode=0o600)

        rc, _ = runner(["docker", "compose", "-f", str(kp_compose), "up", "-d"], kp_compose.parent)
        if rc != 0:
            return _abort_with_rollback(StepOutcome("keypool_cutover", "FAILED", f"docker compose up for keypool exited {rc}"))

        kp_ok, kp_msg = active_probes["keypool"](paths.keypool_health_url)
        if not kp_ok:
            return _abort_with_rollback(StepOutcome("keypool_cutover", "FAILED", f"keypool health probe failed: {kp_msg}"))
        steps.append(StepOutcome("keypool_cutover", "APPLIED", f"keypool rendered & healthy ({kp_msg}).", kp_meta))

        # Step C: voice_phone_agent rebuild + service restart + local health probe
        manifest["rollback_commands"].insert(
            0, {"name": "restart_voice_agent", "cmd": ["systemctl", "restart", paths.voice_service], "cwd": None}
        )
        _save_manifest()

        rc, _ = runner(["npm", "run", "build"], voice_dir)
        if rc != 0:
            return _abort_with_rollback(StepOutcome("voice_phone_agent_cutover", "FAILED", f"voice_phone_agent build exited {rc}", voice_slot_summary))

        rc, _ = runner(["systemctl", "restart", paths.voice_service], None)
        if rc != 0:
            return _abort_with_rollback(StepOutcome("voice_phone_agent_cutover", "FAILED", f"systemctl restart {paths.voice_service} exited {rc}", voice_slot_summary))

        voice_ok, voice_msg = active_probes["voice"](paths.voice_health_url)
        if not voice_ok:
            return _abort_with_rollback(StepOutcome("voice_phone_agent_cutover", "FAILED", f"voice agent health probe failed: {voice_msg}", voice_slot_summary))

        steps.append(StepOutcome(
            "voice_phone_agent_cutover",
            "APPLIED",
            f"voice_phone_agent rebuilt, restarted & healthy ({voice_msg}).",
            voice_slot_summary,
        ))
        _save_manifest()

        report["steps"] = [asdict(s) for s in steps]
        report["overall_ok"] = True
        return report
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def format_report(report: dict[str, Any]) -> str:
    lines = [
        f"=== Dec 16 Cutover ({report.get('mode', '?')}) ===",
    ]
    if report.get("checked_at_utc"):
        lines.append(f"Checked at (UTC): {report['checked_at_utc']}")
    if report.get("burnin_end_utc"):
        lines.append(f"Burn-in ends:     {report['burnin_end_utc']}")
    if report.get("snapshot_dir"):
        lines.append(f"Snapshot dir:     {report['snapshot_dir']}")
    if report.get("error"):
        lines.append(f"ERROR:            {report['error']}")
    lines.append("")
    for s in report.get("steps") or []:
        lines.append(f"[{s['status']:11s}] {s['name']}: {s['summary']}")
    lines.append("")
    lines.append(f"OVERALL: {'PASS' if report.get('overall_ok') else 'FAIL'}")
    if report.get("rolled_back"):
        rb_ok = (report.get("rollback_result") or {}).get("overall_ok")
        lines.append(f"ROLLBACK: {'OK' if rb_ok else 'FAILED'}")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Transactional Dec 16 cutover runner (strict --dry-run default; zero burn-in bypass)."
    )
    mode_grp = ap.add_mutually_exclusive_group()
    mode_grp.add_argument("--dry-run", action="store_true", help="Plan and validate without modifying system (default)")
    mode_grp.add_argument("--apply", action="store_true", help="Execute transactional cutover after burn-in lock expires")
    mode_grp.add_argument("--rollback", action="store_true", help="Restore the latest (or specified) pre-cutover snapshot")

    ap.add_argument("--singbox-config", default="/etc/roxira-proxy/sing-box.json", help="Target sing-box JSON path")
    ap.add_argument("--xray-config", default=None, help="Optional source Xray JSON path for rendering sing-box config")
    ap.add_argument("--hy2-config", default=None, help="Optional source Hysteria2 JSON path for rendering sing-box config")
    ap.add_argument("--direct-suffixes", default=None, help="Optional direct-suffix list file for sing-box routing")
    ap.add_argument("--env-file", default="/opt/roxira_platform/.env", help="Env file path (values are never printed)")
    ap.add_argument("--pool-config", default=None, help="Optional override path to config/key_pool.yaml")
    ap.add_argument("--keypool-generated-dir", default=None, help="Optional override for scripts/infra/key_pool/generated")
    ap.add_argument("--repo-root", default=str(ROOT), help="Repository root path")
    ap.add_argument("--snapshot-root", default="/var/tmp/roxira-dec16-snapshots", help="Directory for pre-cutover snapshots")
    ap.add_argument("--snapshot", default=None, help="Explicit snapshot directory to restore with --rollback")
    ap.add_argument("--json", action="store_true", help="Emit structured JSON report")
    args = ap.parse_args(argv)

    if args.rollback:
        snap = pathlib.Path(args.snapshot) if args.snapshot else find_latest_snapshot(pathlib.Path(args.snapshot_root))
        if snap is None:
            report = {
                "mode": "rollback",
                "dry_run": False,
                "overall_ok": False,
                "error": f"No snapshots found under {args.snapshot_root}",
                "steps": [],
            }
        else:
            report = rollback_snapshot(snap, dry_run=False)
    else:
        paths = CutoverPaths(
            repo_root=pathlib.Path(args.repo_root),
            singbox_config=pathlib.Path(args.singbox_config),
            xray_config=pathlib.Path(args.xray_config) if args.xray_config else None,
            hy2_config=pathlib.Path(args.hy2_config) if args.hy2_config else None,
            direct_suffixes=pathlib.Path(args.direct_suffixes) if args.direct_suffixes else None,
            env_file=pathlib.Path(args.env_file),
            pool_config=pathlib.Path(args.pool_config) if args.pool_config else None,
            keypool_generated_dir=pathlib.Path(args.keypool_generated_dir) if args.keypool_generated_dir else None,
            snapshot_root=pathlib.Path(args.snapshot_root),
        )
        report = run_cutover(paths=paths, apply=bool(args.apply))

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(format_report(report))
    return 0 if report.get("overall_ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
