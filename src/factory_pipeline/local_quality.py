"""Local quality gate combining `pre_pr_auditor` and optional next-gen tools (`ty`, `oxfmt`).

Designed for Factory V3 Self-Heal loops:
  - Runs `pre_pr_auditor.audit_files()` deterministically on all changed files.
  - Opportunistically runs Astral `ty` (Python Rust type-checker) and Oxc `oxfmt`
    (TS/JS Rust formatter) when installed; gracefully skips when absent.
  - Formats actionable Self-Heal feedback so the next agent round fixes defects
    before any git push.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

from src.factory_pipeline import pre_pr_auditor


@dataclass(frozen=True)
class OptionalToolResult:
    tool: str
    status: str  # "passed" | "failed" | "skipped"
    detail: str
    output: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class LocalQualityReport:
    ok: bool
    pre_pr_audit: dict[str, Any]
    optional_tools: tuple[OptionalToolResult, ...]
    self_heal_feedback: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "pre_pr_audit": self.pre_pr_audit,
            "optional_tools": [t.to_dict() for t in self.optional_tools],
            "self_heal_feedback": self.self_heal_feedback,
        }


def _default_run(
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


def find_optional_binary(
    tool_name: str,
    *,
    repo_root: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Locate an optional next-gen binary (`ty` or `oxfmt`) without failing if missing."""
    env = os.environ if env is None else env
    hit = shutil.which(tool_name, path=env.get("PATH"))
    if hit:
        return hit
    candidates = [
        Path.home() / ".local" / "bin" / tool_name,
        Path.home() / ".cargo" / "bin" / tool_name,
    ]
    if repo_root is not None:
        candidates.extend(
            [
                repo_root / "output_apps" / "enterprise_hub" / "node_modules" / ".bin" / tool_name,
                repo_root / ".venv" / "bin" / tool_name,
            ]
        )
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return ""


def run_optional_nextgen_tools(
    repo_root: Path,
    changed_paths: list[str],
    *,
    env: Mapping[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] = _default_run,
    binary_finder: Callable[..., str] = find_optional_binary,
) -> list[OptionalToolResult]:
    """Run `ty` and `oxfmt` over changed files when available; gracefully skip otherwise."""
    results: list[OptionalToolResult] = []
    py_files = [p for p in changed_paths if p.endswith(".py") and (repo_root / p).is_file()]
    ts_files = [
        p
        for p in changed_paths
        if p.endswith((".ts", ".tsx", ".js", ".mjs")) and (repo_root / p).is_file()
    ]

    # 1. Astral `ty` (Rust Python type checker, MIT/Apache-2.0)
    ty_bin = binary_finder("ty", repo_root=repo_root, env=env)
    if not ty_bin:
        results.append(OptionalToolResult(tool="ty", status="skipped", detail="ty not installed"))
    elif not py_files:
        results.append(OptionalToolResult(tool="ty", status="skipped", detail="no changed Python files"))
    else:
        proc = runner([ty_bin, "check", *py_files], cwd=repo_root, timeout=120)
        combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        if proc.returncode == 0:
            results.append(OptionalToolResult(tool="ty", status="passed", detail=f"checked {len(py_files)} Python file(s)"))
        else:
            results.append(
                OptionalToolResult(
                    tool="ty",
                    status="failed",
                    detail=f"ty check failed on {len(py_files)} Python file(s)",
                    output=combined[-2000:],
                )
            )

    # 2. Oxc `oxfmt` (Rust TS/JS formatter, MIT)
    oxfmt_bin = binary_finder("oxfmt", repo_root=repo_root, env=env)
    if not oxfmt_bin:
        results.append(OptionalToolResult(tool="oxfmt", status="skipped", detail="oxfmt not installed"))
    elif not ts_files:
        results.append(OptionalToolResult(tool="oxfmt", status="skipped", detail="no changed TS/JS files"))
    else:
        proc = runner([oxfmt_bin, "--check", *ts_files], cwd=repo_root, timeout=120)
        combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        if proc.returncode == 0:
            results.append(OptionalToolResult(tool="oxfmt", status="passed", detail=f"checked {len(ts_files)} TS/JS file(s)"))
        else:
            results.append(
                OptionalToolResult(
                    tool="oxfmt",
                    status="failed",
                    detail=f"oxfmt --check reported formatting diffs in {len(ts_files)} file(s)",
                    output=combined[-2000:],
                )
            )

    return results


def format_quality_feedback(
    audit_dict: dict[str, Any],
    optional_tools: list[OptionalToolResult] | None = None,
) -> str:
    """Convert pre-PR audit findings and optional tool failures into structured Self-Heal feedback."""
    lines: list[str] = []
    findings = audit_dict.get("findings") or []
    if findings:
        lines.append("### Pre-PR Auditor Findings (fix before push)")
        for f in findings:
            lines.append(
                f"- [{f.get('severity', 'error')}:{f.get('rule', '?')}] "
                f"{f.get('path', '?')}:{f.get('line', 1)} — {f.get('message', '')}"
            )
    for tool in optional_tools or []:
        if tool.status == "failed":
            lines.append(f"### Optional Next-Gen Check Failed: `{tool.tool}`")
            lines.append(tool.detail)
            if tool.output:
                lines.append(tool.output)
    return "\n".join(lines).strip()


def discover_changed_files(
    repo_root: Path,
    base_ref: str = "origin/main",
    *,
    runner: Callable[..., subprocess.CompletedProcess[str]] = _default_run,
) -> list[str]:
    """Safely discover changed + untracked files in a worktree (returns [] if not a git repo)."""
    mb_res = runner(["git", "-C", str(repo_root), "merge-base", base_ref, "HEAD"], timeout=30)
    if mb_res.returncode != 0 or not (mb_res.stdout or "").strip():
        return []
    mb = (mb_res.stdout or "").strip()
    diff_res = runner(["git", "-C", str(repo_root), "diff", "--name-only", "--diff-filter=AMR", mb], timeout=30)
    untracked_res = runner(["git", "-C", str(repo_root), "ls-files", "--others", "--exclude-standard"], timeout=30)
    raw = (diff_res.stdout or "") + "\n" + (untracked_res.stdout or "")
    return sorted({line.strip() for line in raw.splitlines() if line.strip()})


def run_local_quality_gate(
    repo_root: Path,
    *,
    changed_paths: list[str] | None = None,
    base_ref: str = "origin/main",
    allowed_prefixes: tuple[str, ...] = (),
    allowed_exact: frozenset[str] = frozenset(),
    denied_prefixes: tuple[str, ...] = (),
    pr_body: str = "",
    run_optional_tools: bool = True,
    env: Mapping[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] = _default_run,
    binary_finder: Callable[..., str] = find_optional_binary,
) -> LocalQualityReport:
    """Run pre_pr_auditor + optional ty/oxfmt and return structured feedback for Self-Heal."""
    files = (
        list(changed_paths)
        if changed_paths is not None
        else discover_changed_files(repo_root, base_ref=base_ref, runner=runner)
    )
    audit_rep = pre_pr_auditor.audit_files(
        repo_root,
        files,
        allowed_prefixes=allowed_prefixes,
        allowed_exact=allowed_exact,
        denied_prefixes=denied_prefixes,
        pr_body=pr_body,
    )
    opt_results = (
        run_optional_nextgen_tools(
            repo_root,
            files,
            env=env,
            runner=runner,
            binary_finder=binary_finder,
        )
        if run_optional_tools
        else []
    )
    opt_failed = any(r.status == "failed" for r in opt_results)
    audit_dict = audit_rep.to_dict()
    feedback = format_quality_feedback(audit_dict, opt_results)
    return LocalQualityReport(
        ok=(audit_rep.ok and not opt_failed),
        pre_pr_audit=audit_dict,
        optional_tools=tuple(opt_results),
        self_heal_feedback=feedback,
    )
