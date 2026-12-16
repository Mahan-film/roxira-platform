#!/usr/bin/env python3
"""Factory V3 multi-issue batch orchestrator.

Features:
  - Strict `--dry-run` default; real execution requires explicit `--apply`.
  - Whole-batch USD budget cap (`--max-batch-usd`, default 1.50) enforced via
    `src.factory_pipeline.budget`.
  - Automatic path-overlap detection (`src.factory_pipeline.task_contract`):
    non-overlapping issues are grouped into parallel-safe waves, while overlapping
    issues (or migration-bearing tasks) are automatically serialized into sequential
    waves to prevent git merge conflicts.
  - Emits structured JSON + Markdown reports with full secret redaction.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.factory_pipeline import budget as budget_mod  # noqa: E402
from src.factory_pipeline import provider_pool  # noqa: E402
from src.factory_pipeline.task_contract import TaskContract, parallel_safe  # noqa: E402

VALID_EXECUTORS = ("opencode", "claude")
DEFAULT_MAX_BATCH_USD = 1.50
DEFAULT_MAX_PARALLEL = 2

_PATH_HINT_RE = re.compile(
    r"(?:owned|allowed_paths?)\s*:\s*([^\n)]+)",
    re.IGNORECASE,
)
_BARE_PATH_RE = re.compile(
    r"\b((?:src|scripts|docs|output_apps|config|crates|e2e)/[A-Za-z0-9_./-]+)"
)


@dataclass(frozen=True)
class BatchIssueSpec:
    issue: int
    title: str
    allowed_paths: tuple[str, ...]
    needs_migration: bool = False
    estimated_usd: float = 0.15

    def to_contract(self) -> TaskContract:
        paths = self.allowed_paths or (f"__unscoped_issue_{self.issue}__",)
        return TaskContract(
            area="backend",
            allowed_paths=paths,
            needs_migration=self.needs_migration,
            test_command="pytest",
        )


def extract_paths_from_text(text: str) -> tuple[str, ...]:
    """Extract owned/allowed repo paths from an issue body (conservative fallback)."""
    found: list[str] = []
    for m in _PATH_HINT_RE.finditer(text or ""):
        for token in re.split(r"[,;\s]+", m.group(1)):
            clean = token.strip().strip("`'\"").lstrip("/")
            if clean and ".." not in clean and "/" in clean:
                if clean not in found:
                    found.append(clean)
    if not found:
        for m in _BARE_PATH_RE.finditer(text or ""):
            clean = m.group(1).rstrip(".,:;")
            if clean and clean not in found:
                found.append(clean)
    return tuple(found)


def plan_execution_waves(
    specs: list[BatchIssueSpec],
    *,
    max_parallel: int = DEFAULT_MAX_PARALLEL,
) -> tuple[list[list[BatchIssueSpec]], list[str]]:
    """Group issues into conflict-free waves; overlapping paths or migrations are serialized."""
    cap = max(1, int(max_parallel))
    waves: list[list[BatchIssueSpec]] = []
    notes: list[str] = []

    for spec in specs:
        placed = False
        # Unscoped issues (no explicit paths) are conservatively serialized alone.
        if not spec.allowed_paths:
            waves.append([spec])
            notes.append(f"issue #{spec.issue}: no declared path scope -> serialized alone")
            continue

        for wave in waves:
            if len(wave) >= cap:
                continue
            if any(not item.allowed_paths for item in wave):
                continue
            candidate_contracts = [item.to_contract() for item in wave] + [spec.to_contract()]
            if parallel_safe(candidate_contracts):
                wave.append(spec)
                placed = True
                break

        if not placed:
            if waves:
                notes.append(
                    f"issue #{spec.issue}: path/migration overlap or wave full -> deferred to sequential wave {len(waves) + 1}"
                )
            waves.append([spec])

    return waves, notes


def fetch_issue_spec(issue_number: int, *, repo: str = "") -> BatchIssueSpec:
    """Fetch issue title/body via `gh issue view` (best-effort; falls back cleanly)."""
    cmd = ["gh", "issue", "view", str(issue_number), "--json", "number,title,body"]
    if repo:
        cmd.extend(["--repo", repo])
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        if res.returncode == 0 and (res.stdout or "").strip():
            data = json.loads(res.stdout)
            title = str(data.get("title") or f"Issue #{issue_number}")
            body = str(data.get("body") or "")
            paths = extract_paths_from_text(body)
            needs_mig = "migration" in body.lower() or any("/migrations" in p for p in paths)
            return BatchIssueSpec(
                issue=issue_number,
                title=title,
                allowed_paths=paths,
                needs_migration=needs_mig,
            )
    except Exception:
        pass
    return BatchIssueSpec(issue=issue_number, title=f"Issue #{issue_number}", allowed_paths=())


def _default_issue_executor(
    spec: BatchIssueSpec,
    *,
    executor: str,
    apply_mode: bool,
    repo_dir: Path,
    env_file: Path | None,
) -> dict[str, Any]:
    launcher = repo_dir / "scripts" / "dev" / "run_factory_issue.py"
    cmd = [
        sys.executable,
        str(launcher),
        "--issue",
        str(spec.issue),
        "--executor",
        executor,
        "--repo-dir",
        str(repo_dir),
    ]
    if env_file is not None:
        cmd.extend(["--env-file", str(env_file)])
    cmd.append("--apply" if apply_mode else "--dry-run")

    proc = subprocess.run(cmd, cwd=str(repo_dir), capture_output=True, text=True, timeout=1900)
    raw = (proc.stdout or "").strip()
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        parsed = {}
    if not isinstance(parsed, dict) or not parsed:
        return {
            "status": "error",
            "issue": spec.issue,
            "cost_usd": 0.0,
            "error": ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()[-600:],
        }
    return parsed


def run_batch(
    specs: list[BatchIssueSpec],
    *,
    executor: str = "opencode",
    apply_mode: bool = False,
    max_batch_usd: float = DEFAULT_MAX_BATCH_USD,
    max_parallel: int = DEFAULT_MAX_PARALLEL,
    repo_dir: Path = REPO_ROOT,
    env_file: Path | None = None,
    secret_env: dict[str, str] | None = None,
    issue_executor: Callable[..., dict[str, Any]] = _default_issue_executor,
) -> dict[str, Any]:
    """Execute planned waves with strict budget enforcement and secret-redacted telemetry."""
    if executor not in VALID_EXECUTORS:
        raise ValueError(f"unsupported executor: {executor!r}")
    if max_batch_usd <= 0:
        raise ValueError("max_batch_usd must be positive")

    started = time.monotonic()
    waves, scheduling_notes = plan_execution_waves(specs, max_parallel=max_parallel)
    secrets_map = (
        dict(secret_env)
        if secret_env is not None
        else provider_pool.merged_env_source(os.environ, env_file)
    )

    spent_usd = 0.0
    results: list[dict[str, Any]] = []
    halted_reason = ""

    for wave_idx, wave in enumerate(waves, 1):
        state = budget_mod.evaluate(spent_usd, max_batch_usd)
        if state.status == "tripped":
            halted_reason = f"batch budget cap reached (${spent_usd:.4f} / ${max_batch_usd:.2f})"
            for skipped_spec in wave:
                results.append(
                    {
                        "wave": wave_idx,
                        "issue": skipped_spec.issue,
                        "title": skipped_spec.title,
                        "status": "skipped-budget",
                        "cost_usd": 0.0,
                        "pr_url": "",
                    }
                )
            continue

        # Budget-check each item before dispatching the wave
        runnable: list[BatchIssueSpec] = []
        projected = spent_usd
        for item in wave:
            if apply_mode and not budget_mod.can_spend(
                budget_mod.evaluate(projected, max_batch_usd), item.estimated_usd
            ):
                halted_reason = (
                    f"estimated spend would exceed max_batch_usd (${max_batch_usd:.2f}) at issue #{item.issue}"
                )
                results.append(
                    {
                        "wave": wave_idx,
                        "issue": item.issue,
                        "title": item.title,
                        "status": "skipped-budget",
                        "cost_usd": 0.0,
                        "pr_url": "",
                    }
                )
                continue
            projected += item.estimated_usd
            runnable.append(item)

        if not runnable:
            continue

        wave_outputs: list[dict[str, Any]] = []
        if len(runnable) == 1:
            spec = runnable[0]
            out = issue_executor(
                spec,
                executor=executor,
                apply_mode=apply_mode,
                repo_dir=repo_dir,
                env_file=env_file,
            )
            wave_outputs.append({"wave": wave_idx, "title": spec.title, **out})
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=len(runnable)) as pool:
                future_map = {
                    pool.submit(
                        issue_executor,
                        spec,
                        executor=executor,
                        apply_mode=apply_mode,
                        repo_dir=repo_dir,
                        env_file=env_file,
                    ): spec
                    for spec in runnable
                }
                for fut, spec in future_map.items():
                    try:
                        out = fut.result()
                    except Exception as exc:
                        out = {"status": "error", "issue": spec.issue, "cost_usd": 0.0, "error": str(exc)}
                    wave_outputs.append({"wave": wave_idx, "title": spec.title, **out})

        for item_res in wave_outputs:
            item_cost = float(item_res.get("cost_usd") or 0.0)
            spent_usd = round(spent_usd + max(0.0, item_cost), 6)
            for field in ("error", "detail"):
                if item_res.get(field):
                    item_res[field] = provider_pool.redact_secrets(str(item_res[field]), secrets_map)
            results.append(item_res)

    final_budget = budget_mod.evaluate(spent_usd, max_batch_usd)
    return {
        "mode": "apply" if apply_mode else "dry-run",
        "executor": executor,
        "issues_total": len(specs),
        "waves_count": len(waves),
        "wave_plan": [[asdict(s) for s in w] for w in waves],
        "scheduling_notes": scheduling_notes,
        "budget": {
            "cap_usd": max_batch_usd,
            "spent_usd": spent_usd,
            "status": final_budget.status,
            "summary_fa": budget_mod.render_fa(final_budget),
        },
        "halted_reason": halted_reason,
        "results": results,
        "duration_secs": round(time.monotonic() - started, 3),
    }


def render_markdown_report(report: dict[str, Any]) -> str:
    """Render a compact Markdown batch summary (guaranteed secret-free)."""
    b = report["budget"]
    lines = [
        f"# Factory V3 Batch Report (`{report['mode']}` / `{report['executor']}`)",
        "",
        f"- **Issues:** {report['issues_total']} | **Waves:** {report['waves_count']} | **Duration:** {report['duration_secs']}s",
        f"- **Budget:** ${b['spent_usd']:.4f} / ${b['cap_usd']:.2f} (`{b['status']}` — {b['summary_fa']})",
    ]
    if report.get("halted_reason"):
        lines.append(f"- **Halted:** {report['halted_reason']}")
    lines.extend(
        [
            "",
            "| Wave | Issue | Status | Provider / Model | Cost (USD) | PR |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for r in report.get("results") or []:
        pm = f"{r.get('provider') or '-'} / {r.get('model') or '-'}"
        pr = r.get("pr_url") or "-"
        lines.append(
            f"| {r.get('wave', '-')} | #{r.get('issue')} | `{r.get('status')}` | `{pm}` | ${float(r.get('cost_usd') or 0.0):.4f} | {pr} |"
        )
    if report.get("scheduling_notes"):
        lines.extend(["", "## Scheduling Notes"])
        lines.extend(f"- {note}" for note in report["scheduling_notes"])
    return "\n".join(lines) + "\n"


def _load_specs_from_manifest(manifest_path: Path) -> list[BatchIssueSpec]:
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    items = raw if isinstance(raw, list) else raw.get("issues", [])
    specs: list[BatchIssueSpec] = []
    for it in items:
        specs.append(
            BatchIssueSpec(
                issue=int(it["issue"]),
                title=str(it.get("title") or f"Issue #{it['issue']}"),
                allowed_paths=tuple(it.get("allowed_paths") or ()),
                needs_migration=bool(it.get("needs_migration", False)),
                estimated_usd=float(it.get("estimated_usd", 0.15)),
            )
        )
    return specs


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Factory V3 multi-issue batch orchestrator (strict --dry-run default)")
    ap.add_argument("--issues", help="Comma-separated issue numbers (e.g. 101,102,103)")
    ap.add_argument("--manifest", type=Path, default=None, help="JSON manifest of issue specs with allowed_paths")
    ap.add_argument("--executor", choices=VALID_EXECUTORS, default="opencode")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="Preview only (default)")
    mode.add_argument("--apply", action="store_true", help="Execute real ci-box batch")
    ap.add_argument("--max-batch-usd", type=float, default=DEFAULT_MAX_BATCH_USD)
    ap.add_argument("--max-parallel", type=int, default=DEFAULT_MAX_PARALLEL)
    ap.add_argument("--repo-dir", type=Path, default=REPO_ROOT)
    ap.add_argument("--env-file", type=Path, default=None)
    ap.add_argument("--output-json", type=Path, default=None)
    ap.add_argument("--output-md", type=Path, default=None)
    args = ap.parse_args(argv)

    specs: list[BatchIssueSpec] = []
    if args.manifest:
        specs = _load_specs_from_manifest(args.manifest)
    elif args.issues:
        for tok in args.issues.split(","):
            tok = tok.strip()
            if tok:
                specs.append(fetch_issue_spec(int(tok)))
    else:
        ap.error("provide either --issues or --manifest")

    report = run_batch(
        specs,
        executor=args.executor,
        apply_mode=bool(args.apply),
        max_batch_usd=args.max_batch_usd,
        max_parallel=args.max_parallel,
        repo_dir=args.repo_dir,
        env_file=args.env_file,
    )
    json_str = json.dumps(report, indent=2, ensure_ascii=False)
    md_str = render_markdown_report(report)
    if args.output_json:
        args.output_json.write_text(json_str + "\n", encoding="utf-8")
    if args.output_md:
        args.output_md.write_text(md_str, encoding="utf-8")
    print(json_str)
    bad = [r for r in report["results"] if r.get("status") not in {"dry-run", "pr-opened", "no-changes", "skipped", "skipped-budget"}]
    return 0 if not bad else 1


if __name__ == "__main__":
    raise SystemExit(main())
