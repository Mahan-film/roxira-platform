#!/usr/bin/env python3
"""Zero-copy-paste single-command launcher for Factory v2 on roxira-ci.local.

Safety guarantees:
  - Strict `--dry-run` default: never runs an agent, never pushes, and never
    touches GitHub writes unless `--apply` is explicitly passed.
  - Always creates a fresh isolated git worktree from `origin/main` and cleans
    it up unconditionally inside a `finally` block.
  - Optionally hydrates `output_apps/enterprise_hub/node_modules` via
    `scripts/dev/hydrate_worktree_deps.sh` without mutating `package-lock.json`.
  - Runs `output_apps/ecosystem_core/src/factory/agent_runner.py` with
    `AGENT_RUNTIME=ci-box`, `AGENT_USE_WORKTREE=1`, KeyPool-first + `.env` slot
    fallback (zero hardcoded model IDs), and Self-Heal CI loop.
  - Redacts every secret value before printing structured JSON telemetry.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.factory_pipeline import local_quality, provider_pool, python_hydrator, self_heal  # noqa: E402

VALID_EXECUTORS = ("opencode", "claude")
DEFAULT_WORKTREES_ROOT = Path.home() / "roxira-wt" / "factory-runs"
DEFAULT_LEDGER_PATH = Path.home() / ".local" / "state" / "roxira" / "agent_ledger.jsonl"


def _run(
    args: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=str(cwd) if cwd else None,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def resolve_github_token(env: dict[str, str], runner=_run) -> str:
    """Resolve GitHub token from env first, else `gh auth token` (never logged)."""
    for key in ("GITHUB_AGENT_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"):
        val = (env.get(key) or "").strip()
        if val:
            return val
    if not shutil.which("gh"):
        return ""
    res = runner(["gh", "auth", "token"], timeout=15)
    if res.returncode == 0:
        return (res.stdout or "").strip()
    return ""


def parse_last_json_object(raw_stdout: str) -> dict[str, Any]:
    """Extract the trailing JSON object printed by agent_runner.py."""
    text = (raw_stdout or "").strip()
    if not text:
        return {}
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        pass
    decoder = json.JSONDecoder()
    last_obj: dict[str, Any] = {}
    idx = 0
    while idx < len(text):
        brace = text.find("{", idx)
        if brace < 0:
            break
        try:
            obj, end = decoder.raw_decode(text, brace)
            if isinstance(obj, dict):
                last_obj = obj
            idx = end
        except ValueError:
            idx = brace + 1
    return last_obj


def prepare_isolated_worktree(
    repo_dir: Path,
    worktrees_root: Path,
    issue_number: int,
    *,
    base_ref: str = "origin/main",
    runner=_run,
) -> Path:
    """Fetch origin/main (best-effort) and create a detached isolated worktree."""
    worktrees_root.mkdir(parents=True, exist_ok=True)
    runner(["git", "fetch", "origin", "main", "--quiet"], cwd=repo_dir, timeout=60)
    stamp = int(time.time() * 1000)
    wt_path = worktrees_root / f"launcher-issue-{issue_number}-{stamp}"
    res = runner(
        ["git", "worktree", "add", "--detach", str(wt_path), base_ref],
        cwd=repo_dir,
        timeout=120,
    )
    if res.returncode != 0:
        raise RuntimeError(f"git worktree add failed: {(res.stderr or res.stdout).strip()}")
    return wt_path


def cleanup_isolated_worktree(repo_dir: Path, wt_path: Path | None, *, runner=_run) -> None:
    """Always remove the temporary launcher worktree cleanly."""
    if wt_path is None:
        return
    runner(["git", "worktree", "remove", "--force", str(wt_path)], cwd=repo_dir, timeout=60)
    if wt_path.exists():
        shutil.rmtree(wt_path, ignore_errors=True)
    runner(["git", "worktree", "prune"], cwd=repo_dir, timeout=30)


def hydrate_worktree_dependencies(
    wt_path: Path,
    *,
    skip_hydrate: bool = False,
    runner=_run,
) -> dict[str, Any]:
    """Hydrate enterprise_hub node_modules via hydrate_worktree_deps.sh without touching lockfiles."""
    if skip_hydrate:
        return {"hydrated": False, "skipped": True, "reason": "--skip-hydrate"}
    script = wt_path / "scripts" / "dev" / "hydrate_worktree_deps.sh"
    hub_dir = wt_path / "output_apps" / "enterprise_hub"
    if not script.is_file() or not (hub_dir / "package-lock.json").is_file():
        return {"hydrated": False, "skipped": True, "reason": "hydrate script or lockfile absent"}
    res = runner(["bash", str(script), str(hub_dir)], cwd=wt_path, timeout=240)
    if res.returncode != 0:
        detail = (res.stderr or res.stdout).strip()[-400:]
        return {"hydrated": False, "skipped": False, "error": detail}
    return {"hydrated": True, "skipped": False, "app": "output_apps/enterprise_hub"}


def build_runner_env(
    base_env: dict[str, str],
    *,
    apply_mode: bool,
    executor: str,
    env_file: Path | None,
    worktrees_root: Path,
    ledger_path: Path,
    max_heal_rounds: int,
    ci_command: str,
    github_token: str,
) -> dict[str, str]:
    """Construct environment for agent_runner.py with strict ci-box + worktree enforcement."""
    env = dict(base_env)
    env["AGENT_EXECUTOR"] = executor
    env["AGENT_USE_WORKTREE"] = "1"
    env["AGENT_WORKTREES_ROOT"] = str(worktrees_root / "agent-runs")
    env["AGENT_LEDGER_PATH"] = str(ledger_path)
    env["AGENT_SELF_HEAL_ROUNDS"] = str(max(0, int(max_heal_rounds)))
    env["AGENT_CI_COMMAND"] = ci_command
    env["AGENT_PRE_PR_AUDIT"] = "1"
    env["AGENT_NEXTGEN_TOOLS"] = "1"
    if env_file is not None:
        env["AGENT_ENV_FILE"] = str(env_file)
    if apply_mode:
        env["AGENT_ENABLED"] = "1"
        env["AGENT_RUNTIME"] = "ci-box"
    else:
        env["AGENT_ENABLED"] = "0"
        env.pop("AGENT_RUNTIME", None)
    if github_token:
        env["GITHUB_AGENT_TOKEN"] = github_token
    return env


def launch_issue(
    *,
    issue_number: int,
    executor: str = "opencode",
    apply_mode: bool = False,
    repo_dir: Path = REPO_ROOT,
    worktrees_root: Path = DEFAULT_WORKTREES_ROOT,
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    env_file: Path | None = None,
    max_heal_rounds: int = self_heal.DEFAULT_MAX_HEAL_ROUNDS,
    ci_command: str = self_heal.DEFAULT_CI_COMMAND,
    skip_hydrate: bool = False,
    skip_py_hydrate: bool = False,
    skip_pre_pr_audit: bool = False,
    base_ref: str = "origin/main",
    base_env: dict[str, str] | None = None,
    runner=_run,
) -> dict[str, Any]:
    """Execute one issue through an isolated worktree + agent_runner.py and return redacted JSON."""
    if executor not in VALID_EXECUTORS:
        raise ValueError(f"unsupported executor: {executor!r} (expected {VALID_EXECUTORS})")

    started = time.monotonic()
    env_map = dict(os.environ if base_env is None else base_env)
    resolved_env_file = env_file
    if resolved_env_file is None:
        default_dot_env = repo_dir / ".env"
        if default_dot_env.is_file():
            resolved_env_file = default_dot_env

    merged_secrets = provider_pool.merged_env_source(env_map, resolved_env_file)
    gh_token = resolve_github_token(env_map, runner=runner) if apply_mode else ""
    if gh_token:
        merged_secrets["GITHUB_AGENT_TOKEN"] = gh_token

    if apply_mode and not gh_token:
        return {
            "status": "error",
            "mode": "apply",
            "issue": issue_number,
            "executor": executor,
            "error": "GITHUB_AGENT_TOKEN not set and `gh auth token` unavailable",
            "duration_secs": round(time.monotonic() - started, 3),
        }

    wt_path: Path | None = None
    cleaned_up = False
    try:
        wt_path = prepare_isolated_worktree(
            repo_dir, worktrees_root, issue_number, base_ref=base_ref, runner=runner
        )
        hydrate_info = hydrate_worktree_dependencies(
            wt_path, skip_hydrate=skip_hydrate or (not apply_mode), runner=runner
        )
        if skip_py_hydrate:
            py_hydrate_info = {"ok": True, "strategy": "skipped", "python_bin": sys.executable}
        else:
            py_res = python_hydrator.hydrate_python_worktree(wt_path, env=env_map, runner=runner)
            py_hydrate_info = py_res.to_dict()

        child_env = build_runner_env(
            env_map,
            apply_mode=apply_mode,
            executor=executor,
            env_file=resolved_env_file,
            worktrees_root=worktrees_root,
            ledger_path=ledger_path,
            max_heal_rounds=max_heal_rounds,
            ci_command=ci_command,
            github_token=gh_token,
        )

        if py_hydrate_info.get("venv_dir"):
            venv_bin = str(Path(py_hydrate_info["venv_dir"]) / "bin")
            child_env["PATH"] = f"{venv_bin}:{child_env.get('PATH', '')}"
            child_env["LOCAL_CI_VENV"] = str(py_hydrate_info["venv_dir"])
        python_exec = py_hydrate_info.get("python_bin") or sys.executable
        agent_script = wt_path / "output_apps" / "ecosystem_core" / "src" / "factory" / "agent_runner.py"
        cmd = [
            python_exec,
            str(agent_script),
            "--issue",
            str(issue_number),
            "--repo-dir",
            str(wt_path),
        ]
        if not apply_mode:
            cmd.append("--dry-run")

        proc = runner(cmd, cwd=wt_path, env=child_env, timeout=1800)
        parsed = parse_last_json_object(proc.stdout or "")

        quality_report: dict[str, Any] = {"ok": True, "skipped": True}
        extra_audit_heal_rounds = 0
        if not skip_pre_pr_audit:
            qr = local_quality.run_local_quality_gate(
                wt_path,
                base_ref=base_ref,
                env=child_env,
                runner=runner,
            )
            quality_report = qr.to_dict()
            # If pre-PR audit or optional next-gen checks fail during apply, feed structured
            # findings back into a bounded Self-Heal re-run before allowing push/completion.
            remaining_heal = max(0, int(max_heal_rounds) - int(parsed.get("self_heal_rounds") or 0))
            while apply_mode and not qr.ok and remaining_heal > 0:
                extra_audit_heal_rounds += 1
                remaining_heal -= 1
                heal_env = dict(child_env)
                heal_env["AGENT_SELF_HEAL_FEEDBACK"] = provider_pool.redact_secrets(
                    qr.self_heal_feedback, merged_secrets
                )
                heal_env["AGENT_SELF_HEAL_ROUND"] = str(extra_audit_heal_rounds)
                proc = runner(cmd, cwd=wt_path, env=heal_env, timeout=1800)
                parsed = parse_last_json_object(proc.stdout or "")
                qr = local_quality.run_local_quality_gate(
                    wt_path,
                    base_ref=base_ref,
                    env=heal_env,
                    runner=runner,
                )
                quality_report = qr.to_dict()

        computed_status = parsed.get("status") or ("error" if proc.returncode != 0 else "ok")
        if apply_mode and not skip_pre_pr_audit and not quality_report.get("ok", True):
            computed_status = "audit-failed"
        total_heal_rounds = int(parsed.get("self_heal_rounds") or 0) + extra_audit_heal_rounds

        result: dict[str, Any] = {
            "status": computed_status,
            "mode": "apply" if apply_mode else "dry-run",
            "issue": issue_number,
            "executor": parsed.get("executor") or executor,
            "provider": parsed.get("provider", ""),
            "model": parsed.get("model", ""),
            "key_slot": parsed.get("key_slot", ""),
            "branch": parsed.get("branch", ""),
            "self_heal_rounds": total_heal_rounds,
            "ci_passed": parsed.get("ci_passed", False),
            "cost_usd": parsed.get("cost_usd", 0.0),
            "cost_breakdown": parsed.get("cost_breakdown", []),
            "tokens_in": parsed.get("tokens_in", 0),
            "tokens_out": parsed.get("tokens_out", 0),
            "pr_url": parsed.get("pr_url", ""),
            "hydrate": hydrate_info,
            "python_hydrate": py_hydrate_info,
            "pre_pr_audit": quality_report,
            "returncode": proc.returncode,
            "duration_secs": round(time.monotonic() - started, 3),
        }
        if parsed.get("preflight"):
            result["preflight"] = parsed["preflight"]
        if parsed.get("route_plan"):
            result["route_plan"] = parsed["route_plan"]
        if parsed.get("detail"):
            result["detail"] = provider_pool.redact_secrets(str(parsed["detail"]), merged_secrets)
        if proc.returncode != 0 and not parsed:
            err_tail = (proc.stderr or proc.stdout or "").strip()[-800:]
            result["error"] = provider_pool.redact_secrets(err_tail, merged_secrets)
        return result
    finally:
        cleanup_isolated_worktree(repo_dir, wt_path, runner=runner)
        cleaned_up = True
        _ = cleaned_up


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Single-command Factory v2 issue launcher (strict --dry-run default)")
    ap.add_argument("--issue", type=int, required=True, help="GitHub issue number labelled `agent`")
    ap.add_argument("--executor", choices=VALID_EXECUTORS, default="opencode")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="Preview only (default)")
    mode.add_argument("--apply", action="store_true", help="Execute real ci-box run and open a PR")
    ap.add_argument("--repo-dir", type=Path, default=REPO_ROOT)
    ap.add_argument("--worktrees-root", type=Path, default=DEFAULT_WORKTREES_ROOT)
    ap.add_argument("--ledger-path", type=Path, default=DEFAULT_LEDGER_PATH)
    ap.add_argument("--env-file", type=Path, default=None)
    ap.add_argument("--max-heal-rounds", type=int, default=self_heal.DEFAULT_MAX_HEAL_ROUNDS)
    ap.add_argument("--ci-command", default=self_heal.DEFAULT_CI_COMMAND)
    ap.add_argument("--base-ref", default="origin/main")
    ap.add_argument("--skip-hydrate", action="store_true")
    ap.add_argument("--skip-py-hydrate", action="store_true")
    ap.add_argument("--skip-pre-pr-audit", action="store_true")
    ap.add_argument("--output-json", type=Path, default=None)
    args = ap.parse_args(argv)

    apply_mode = bool(args.apply)
    report = launch_issue(
        issue_number=args.issue,
        executor=args.executor,
        apply_mode=apply_mode,
        repo_dir=args.repo_dir,
        worktrees_root=args.worktrees_root,
        ledger_path=args.ledger_path,
        env_file=args.env_file,
        max_heal_rounds=args.max_heal_rounds,
        ci_command=args.ci_command,
        skip_hydrate=args.skip_hydrate,
        skip_py_hydrate=args.skip_py_hydrate,
        skip_pre_pr_audit=args.skip_pre_pr_audit,
        base_ref=args.base_ref,
    )
    rendered = json.dumps(report, indent=2, ensure_ascii=False)
    if args.output_json:
        args.output_json.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    ok_statuses = {"dry-run", "pr-opened", "no-changes", "skipped"}
    return 0 if report.get("status") in ok_statuses else 1


if __name__ == "__main__":
    raise SystemExit(main())
