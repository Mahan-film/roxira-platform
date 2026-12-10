#!/usr/bin/env python3
"""Diff-scoped target selector and summary formatter for accounting Stryker runs (T222 / #936)."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Iterable

ACCOUNTING_PREFIX = "output_apps/enterprise_hub/modules/accounting/"
HUB_PREFIX = "output_apps/enterprise_hub/"
EXCLUDED_SUFFIXES = (
    ".spec.ts",
    ".pg.spec.ts",
    ".test.ts",
    ".d.ts",
    ".migration.ts",
    ".entity.ts",
    ".dto.ts",
    ".module.ts",
)


def select_accounting_targets(
    changed_paths: Iterable[str],
    repo_root: Path | None = None,
) -> list[str]:
    """Filter changed repo paths to mutable accounting TypeScript source files."""
    selected: list[str] = []
    seen: set[str] = set()
    for raw in changed_paths:
        path = raw.strip().replace("\\", "/")
        if not path.startswith(ACCOUNTING_PREFIX):
            continue
        if not path.endswith(".ts"):
            continue
        if any(path.endswith(suffix) for suffix in EXCLUDED_SUFFIXES):
            continue
        if "/__fixtures__/" in path or "/__mocks__/" in path:
            continue
        if repo_root is not None and not (repo_root / path).is_file():
            continue
        rel = path[len(HUB_PREFIX) :]
        if rel not in seen:
            seen.add(rel)
            selected.append(rel)
    return sorted(selected)


def git_changed_files(base: str, head: str, repo_root: Path) -> list[str]:
    proc = subprocess.run(
        ["git", "diff", "--name-only", "--diff-filter=ACMR", f"{base}...{head}"],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=True,
    )
    return [line for line in proc.stdout.splitlines() if line.strip()]


def summarize_mutation_report(
    report_path: Path,
    mode: str,
    targets: str = "",
) -> str:
    """Render a Markdown summary table from Stryker JSON report (report-only)."""
    header = f"### Accounting Mutation Report ({mode}, report-only)\n"
    if not report_path.is_file():
        return (
            header
            + f"\n- **Targets:** `{targets or 'default (stryker.ledger.config.json)'}`\n"
            + f"- **Status:** No mutation report found at `{report_path}` (skipped or runner exited before writing JSON).\n"
        )

    data = json.loads(report_path.read_text(encoding="utf-8"))
    files = data.get("files", {}) if isinstance(data, dict) else {}

    counts = {
        "Killed": 0,
        "Timeout": 0,
        "Survived": 0,
        "NoCoverage": 0,
        "Ignored": 0,
        "CompileError": 0,
        "RuntimeError": 0,
    }
    per_file_rows: list[str] = []

    for fname in sorted(files.keys()):
        entry = files[fname] or {}
        mutants = entry.get("mutants", []) if isinstance(entry, dict) else []
        f_killed = 0
        f_survived = 0
        f_nocov = 0
        for m in mutants:
            status = (m or {}).get("status", "")
            if status in counts:
                counts[status] += 1
            if status in ("Killed", "Timeout"):
                f_killed += 1
            elif status == "Survived":
                f_survived += 1
            elif status == "NoCoverage":
                f_nocov += 1
        f_total = f_killed + f_survived + f_nocov
        f_score = f"{(f_killed / f_total * 100.0):.1f}%" if f_total > 0 else "N/A"
        per_file_rows.append(
            f"| `{fname}` | {f_score} | {f_killed} | {f_survived} | {f_nocov} |"
        )

    detected = counts["Killed"] + counts["Timeout"]
    total_scored = detected + counts["Survived"] + counts["NoCoverage"]
    score_str = f"{(detected / total_scored * 100.0):.1f}%" if total_scored > 0 else "N/A"

    lines = [
        header,
        f"- **Mutation score:** **{score_str}** ({detected}/{total_scored} detected; report-only, no gate)",
        f"- **Breakdown:** Killed={counts['Killed']}, Timeout={counts['Timeout']}, "
        f"Survived={counts['Survived']}, NoCoverage={counts['NoCoverage']}, "
        f"Ignored={counts['Ignored']}, Errors={counts['CompileError'] + counts['RuntimeError']}",
    ]
    if targets:
        lines.append(f"- **Targets:** `{targets}`")
    if per_file_rows:
        lines.append("")
        lines.append("| File | Score | Detected | Survived | NoCoverage |")
        lines.append("|---|---:|---:|---:|---:|")
        lines.extend(per_file_rows)
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_targets = sub.add_parser("targets", help="Print comma-separated changed accounting targets")
    p_targets.add_argument("--base", required=True)
    p_targets.add_argument("--head", default="HEAD")
    p_targets.add_argument("--repo-root", default=".")

    p_summary = sub.add_parser("summary", help="Print Markdown summary from Stryker JSON report")
    p_summary.add_argument("--report", required=True)
    p_summary.add_argument("--mode", choices=("pr-diff", "nightly"), required=True)
    p_summary.add_argument("--targets", default="")

    args = parser.parse_args(argv)
    if args.cmd == "targets":
        root = Path(args.repo_root).resolve()
        changed = git_changed_files(args.base, args.head, root)
        targets = select_accounting_targets(changed, repo_root=root)
        print(",".join(targets))
        return 0

    if args.cmd == "summary":
        print(summarize_mutation_report(Path(args.report), args.mode, args.targets), end="")
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
