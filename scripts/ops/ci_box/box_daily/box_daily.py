#!/usr/bin/env python3
"""Scripted daily `BOX: daily <date>` reporter for #592 (B7, #1556). Stdlib only, zero tokens."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

REPO = "Mahan-film/roxira-platform"
TRACKING_ISSUE = 592
DEFAULT_STATE_DIR = Path.home() / ".local/state/roxira"
LANE_RE = re.compile(r"\b(L[1-8])\b", re.IGNORECASE)


def _run(
    cmd: list[str],
    *,
    env: dict[str, str] | None = None,
    stdin_text: str | None = None,
) -> tuple[int, str, str]:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    proc = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        env=merged_env,
        timeout=30,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def _gh_env(proxy: str = "") -> dict[str, str]:
    env = {"GH_PROMPT_DISABLED": "1"}
    if proxy:
        for k in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
            env[k] = proxy
    return env


def fetch_box_health(repo: str = REPO, proxy: str = "", runner=_run) -> str | None:
    rc, out, _ = runner(
        ["gh", "api", f"repos/{repo}/actions/variables/CI_BOX_HEALTH", "--jq", ".value"],
        env=_gh_env(proxy),
    )
    if rc != 0:
        return None
    val = out.strip()
    return val or None


def fetch_recent_prs(repo: str = REPO, proxy: str = "", runner=_run) -> list[dict]:
    rc, out, _ = runner(
        [
            "gh",
            "pr",
            "list",
            "-R",
            repo,
            "--state",
            "all",
            "--limit",
            "100",
            "--json",
            "number,state,mergedAt,createdAt,headRefName,labels",
        ],
        env=_gh_env(proxy),
    )
    if rc != 0 or not out.strip():
        return []
    try:
        data = json.loads(out)
        return data if isinstance(data, list) else []
    except json.JSONDecodeError:
        return []


def _pr_lane(pr: dict) -> str | None:
    for lbl in pr.get("labels") or []:
        name = lbl.get("name", "") if isinstance(lbl, dict) else str(lbl)
        if name.lower().startswith("lane:"):
            m = LANE_RE.search(name[5:])
            if m:
                return m.group(1).upper()
    branch = str(pr.get("headRefName") or "")
    m = re.search(r"antigravity-(l[1-8])-", branch, re.IGNORECASE)
    if m:
        return m.group(1).upper()
    return None


def summarize_pr_counts(prs: list[dict], since_utc: dt.datetime) -> dict[str, dict[str, int]]:
    counts: dict[str, dict[str, int]] = {}
    for pr in prs:
        lane = _pr_lane(pr)
        if not lane:
            continue
        created_raw = pr.get("createdAt")
        merged_raw = pr.get("mergedAt")
        opened = False
        merged = False
        if created_raw:
            try:
                created_dt = dt.datetime.fromisoformat(created_raw.replace("Z", "+00:00"))
                opened = created_dt >= since_utc
            except ValueError:
                pass
        if merged_raw:
            try:
                merged_dt = dt.datetime.fromisoformat(merged_raw.replace("Z", "+00:00"))
                merged = merged_dt >= since_utc
            except ValueError:
                pass
        if opened or merged:
            entry = counts.setdefault(lane, {"opened": 0, "merged": 0})
            if opened:
                entry["opened"] += 1
            if merged:
                entry["merged"] += 1
    return dict(sorted(counts.items()))


def collect_failed_units(runner=_run) -> list[str]:
    units: list[str] = []
    for cmd in (
        ["systemctl", "--user", "--failed", "--no-legend", "--plain"],
        ["systemctl", "--failed", "--no-legend", "--plain"],
    ):
        try:
            rc, out, _ = runner(cmd)
        except OSError:
            continue
        if rc == 0 and out.strip():
            for line in out.splitlines():
                tok = line.strip().split()
                if tok:
                    units.append(tok[0])
    return sorted(set(units))


def collect_sheds(shed_file: Path | None = None) -> int:
    if shed_file is None or not shed_file.exists():
        return 0
    try:
        text = shed_file.read_text(encoding="utf-8").strip()
        return int(text.split()[0]) if text else 0
    except (OSError, ValueError):
        return 0


def format_daily_report(
    *,
    date_str: str,
    health_line: str | None,
    pr_counts: dict[str, dict[str, int]],
    sheds: int,
    failed_units: list[str],
) -> str:
    health_txt = health_line.strip() if health_line and health_line.strip() else "unavailable"
    if pr_counts:
        lane_txt = ", ".join(
            f"{lane}: +{v['opened']}/merged {v['merged']}" for lane, v in pr_counts.items()
        )
    else:
        lane_txt = "none"
    units_txt = ", ".join(failed_units) if failed_units else "none"
    lines = [
        f"BOX: daily {date_str}",
        f"- health: `{health_txt}`",
        f"- lanes (24h): {lane_txt}",
        f"- sheds: {sheds}",
        f"- failed units: {units_txt}",
    ]
    return "\n".join(lines)


def already_posted_today(
    *,
    date_str: str,
    marker_path: Path,
    repo: str = REPO,
    issue: int = TRACKING_ISSUE,
    proxy: str = "",
    runner=_run,
) -> bool:
    if marker_path.exists():
        try:
            if marker_path.read_text(encoding="utf-8").strip() == date_str:
                return True
        except OSError:
            pass
    rc, out, _ = runner(
        [
            "gh",
            "api",
            f"repos/{repo}/issues/{issue}/comments?per_page=30&direction=desc",
            "--jq",
            ".[].body",
        ],
        env=_gh_env(proxy),
    )
    if rc == 0 and f"BOX: daily {date_str}" in out:
        return True
    return False


def post_daily_report(
    body: str,
    *,
    date_str: str,
    marker_path: Path,
    repo: str = REPO,
    issue: int = TRACKING_ISSUE,
    proxy: str = "",
    dry_run: bool = False,
    runner=_run,
) -> int:
    print(body)
    if dry_run:
        return 0
    rc, _, err = runner(
        ["gh", "issue", "comment", str(issue), "-R", repo, "--body-file", "-"],
        env=_gh_env(proxy),
        stdin_text=body + "\n",
    )
    if rc != 0:
        print(f"box_daily: gh issue comment failed: {err.strip()}", file=sys.stderr)
        return rc
    marker_path.parent.mkdir(parents=True, exist_ok=True)
    marker_path.write_text(date_str + "\n", encoding="utf-8")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Post daily BOX: daily <date> report on #592.")
    ap.add_argument("--repo", default=REPO)
    ap.add_argument("--issue", type=int, default=TRACKING_ISSUE)
    ap.add_argument("--proxy", default=os.environ.get("HTTPS_PROXY", ""))
    ap.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    ap.add_argument("--shed-file", type=Path, default=None)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args(argv)

    now = dt.datetime.now(dt.UTC)
    date_str = now.strftime("%Y-%m-%d")
    marker_path = args.state_dir / "box-daily.last"

    if not args.force and not args.dry_run:
        if already_posted_today(
            date_str=date_str,
            marker_path=marker_path,
            repo=args.repo,
            issue=args.issue,
            proxy=args.proxy,
        ):
            print(f"box_daily: already posted for {date_str}; skipping")
            return 0

    health_line = fetch_box_health(repo=args.repo, proxy=args.proxy)
    prs = fetch_recent_prs(repo=args.repo, proxy=args.proxy)
    pr_counts = summarize_pr_counts(prs, now - dt.timedelta(hours=24))
    sheds = collect_sheds(args.shed_file)
    failed_units = collect_failed_units()

    body = format_daily_report(
        date_str=date_str,
        health_line=health_line,
        pr_counts=pr_counts,
        sheds=sheds,
        failed_units=failed_units,
    )
    return post_daily_report(
        body,
        date_str=date_str,
        marker_path=marker_path,
        repo=args.repo,
        issue=args.issue,
        proxy=args.proxy,
        dry_run=args.dry_run,
    )


if __name__ == "__main__":
    raise SystemExit(main())
