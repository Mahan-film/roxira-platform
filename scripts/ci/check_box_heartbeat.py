#!/usr/bin/env python3
"""Off-box dead-man switch for the CI box heartbeat (#1554 / B3).

Evaluates repo variable ``CI_BOX_HEARTBEAT`` ("<epoch> <light-online> <docker-online>")
and maintains ONE deduplicated alert comment on issue #965 (editing while stale, and
closing the loop with RESOLVED once the heartbeat recovers). Pure stdlib.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Protocol

DEFAULT_ISSUE_NUMBER = 965
DEFAULT_MAX_AGE_SECONDS = 3600
DEFAULT_REPO = "Mahan-film/roxira-platform"
ALERT_PREFIX = "ALERT: box heartbeat stale since "
OPEN_MARKER = "<!-- box-heartbeat-switch:open -->"
RESOLVED_MARKER = "<!-- box-heartbeat-switch:resolved -->"
_STALE_SINCE_RE = re.compile(r"ALERT: box heartbeat stale since (\S+)")


class IssueCommentsApi(Protocol):
    def list_comments(self, repo: str, issue: int) -> list[dict[str, Any]]: ...
    def create_comment(self, repo: str, issue: int, body: str) -> dict[str, Any]: ...
    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]: ...


class GitHubRestIssueApi:
    """Minimal GitHub REST client using urllib so ubuntu-slim needs no extra deps."""

    def __init__(self, token: str, api_base: str = "https://api.github.com") -> None:
        self.token = token
        self.api_base = api_base.rstrip("/")

    def _request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
        url = f"{self.api_base}/{path.lstrip('/')}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self.token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "roxira-box-heartbeat-watchdog",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"GitHub API {method} {path} failed ({exc.code}): {detail}") from exc

    def list_comments(self, repo: str, issue: int) -> list[dict[str, Any]]:
        comments: list[dict[str, Any]] = []
        page = 1
        while True:
            batch = self._request("GET", f"repos/{repo}/issues/{issue}/comments?per_page=100&page={page}")
            if not isinstance(batch, list) or not batch:
                break
            comments.extend(batch)
            if len(batch) < 100:
                break
            page += 1
        return comments

    def create_comment(self, repo: str, issue: int, body: str) -> dict[str, Any]:
        return self._request("POST", f"repos/{repo}/issues/{issue}/comments", {"body": body})

    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]:
        return self._request("PATCH", f"repos/{repo}/issues/comments/{comment_id}", {"body": body})


def format_utc(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_heartbeat(raw: str) -> tuple[int, str, str] | None:
    """Parse ``"<unix-epoch> [<light-online> <docker-online>]"``; return None if unusable."""
    parts = (raw or "").strip().split()
    if not parts or not parts[0].isdigit():
        return None
    epoch = int(parts[0])
    if epoch <= 0:
        return None
    light = parts[1] if len(parts) > 1 else "?"
    docker = parts[2] if len(parts) > 2 else "?"
    return epoch, light, docker


def evaluate_heartbeat(
    raw: str,
    *,
    now: float,
    max_age_seconds: int = DEFAULT_MAX_AGE_SECONDS,
) -> dict[str, Any]:
    now_int = int(now)
    now_utc = format_utc(now_int)
    parsed = parse_heartbeat(raw)
    if parsed is None:
        return {
            "status": "invalid",
            "stale": False,
            "reason": "CI_BOX_HEARTBEAT is unset or malformed",
            "now_epoch": now_int,
            "now_utc": now_utc,
            "max_age_seconds": max_age_seconds,
            "raw": (raw or "").strip(),
        }

    hb_epoch, light, docker = parsed
    age_seconds = max(0, now_int - hb_epoch)
    stale = age_seconds > max_age_seconds
    return {
        "status": "stale" if stale else "fresh",
        "stale": stale,
        "heartbeat_epoch": hb_epoch,
        "heartbeat_utc": format_utc(hb_epoch),
        "age_seconds": age_seconds,
        "age_minutes": round(age_seconds / 60.0, 1),
        "max_age_seconds": max_age_seconds,
        "light_online": light,
        "docker_online": docker,
        "now_epoch": now_int,
        "now_utc": now_utc,
        "raw": raw.strip(),
    }


def find_open_alert_comment(comments: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Return the latest unresolved watchdog alert comment on #965, if any."""
    for comment in reversed(comments):
        body = comment.get("body") or ""
        if OPEN_MARKER in body:
            return comment
        if body.startswith(ALERT_PREFIX) and RESOLVED_MARKER not in body and not body.startswith("RESOLVED:"):
            return comment
    return None


def format_alert_body(ev: dict[str, Any]) -> str:
    thresh_min = round(ev["max_age_seconds"] / 60.0, 1)
    return "\n".join(
        [
            f"{ALERT_PREFIX}{ev['heartbeat_utc']}",
            "",
            f"- Heartbeat age: `{ev['age_minutes']} min` (threshold: `{thresh_min} min`)",
            f"- Last heartbeat: `{ev['heartbeat_utc']}` (epoch `{ev['heartbeat_epoch']}`; runners light=`{ev['light_online']}`, docker=`{ev['docker_online']}`)",
            f"- Last checked (UTC): `{ev['now_utc']}`",
            "",
            OPEN_MARKER,
        ]
    )


def format_resolved_body(ev: dict[str, Any], previous_body: str = "") -> str:
    match = _STALE_SINCE_RE.search(previous_body or "")
    stale_note = f"; previously stale since `{match.group(1)}`" if match else ""
    return "\n".join(
        [
            f"RESOLVED: box heartbeat recovered at {ev['now_utc']} (age `{ev['age_minutes']} min`{stale_note})",
            "",
            f"- Fresh heartbeat: `{ev['heartbeat_utc']}` (epoch `{ev['heartbeat_epoch']}`; runners light=`{ev['light_online']}`, docker=`{ev['docker_online']}`)",
            f"- Resolved at (UTC): `{ev['now_utc']}`",
            "",
            RESOLVED_MARKER,
        ]
    )


def reconcile_heartbeat(
    raw_heartbeat: str,
    *,
    api: IssueCommentsApi | None,
    repo: str = DEFAULT_REPO,
    issue: int = DEFAULT_ISSUE_NUMBER,
    now: float | None = None,
    max_age_seconds: int = DEFAULT_MAX_AGE_SECONDS,
    dry_run: bool = False,
    clock: Callable[[], float] = time.time,
) -> dict[str, Any]:
    ev = evaluate_heartbeat(
        raw_heartbeat,
        now=clock() if now is None else now,
        max_age_seconds=max_age_seconds,
    )
    if ev["status"] == "invalid":
        return {**ev, "action": "noop_invalid", "comment_id": None}

    open_comment = find_open_alert_comment(api.list_comments(repo, issue)) if api is not None else None
    comment_id = open_comment.get("id") if open_comment else None

    if ev["stale"]:
        body = format_alert_body(ev)
        if open_comment is not None:
            action = "dry_run_update_alert" if dry_run else "update_alert"
            if not dry_run:
                if api is None:
                    raise RuntimeError("GitHub API client is required when dry_run is False")
                res = api.update_comment(repo, int(comment_id), body)
                comment_id = res.get("id", comment_id)
        else:
            action = "dry_run_create_alert" if dry_run else "create_alert"
            if not dry_run:
                if api is None:
                    raise RuntimeError("GitHub API client is required when dry_run is False")
                res = api.create_comment(repo, issue, body)
                comment_id = res.get("id")
        return {**ev, "action": action, "comment_id": comment_id}

    if open_comment is not None:
        body = format_resolved_body(ev, open_comment.get("body") or "")
        action = "dry_run_resolve_alert" if dry_run else "resolve_alert"
        if not dry_run:
            if api is None:
                raise RuntimeError("GitHub API client is required when dry_run is False")
            res = api.update_comment(repo, int(comment_id), body)
            comment_id = res.get("id", comment_id)
        return {**ev, "action": action, "comment_id": comment_id}

    return {**ev, "action": "noop_fresh", "comment_id": None}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Off-box CI box heartbeat dead-man switch")
    p.add_argument("--heartbeat", default=None, help="Raw CI_BOX_HEARTBEAT value (default: env CI_BOX_HEARTBEAT)")
    p.add_argument("--max-age-minutes", type=float, default=60.0, help="Stale threshold in minutes (default: 60)")
    p.add_argument("--issue", type=int, default=DEFAULT_ISSUE_NUMBER, help="Target issue number (default: 965)")
    p.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", DEFAULT_REPO))
    p.add_argument("--now", type=float, default=None, help="Override current epoch seconds (testing/dry-run)")
    p.add_argument("--dry-run", action="store_true", help="Print decision without writing GitHub comments")
    p.add_argument("--json", action="store_true", help="Emit single-line JSON decision")
    return p


def main(argv: list[str] | None = None, *, now_fn: Callable[[], float] = time.time) -> int:
    args = build_parser().parse_args(argv)
    raw_hb = os.environ.get("CI_BOX_HEARTBEAT", "") if args.heartbeat is None else args.heartbeat
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    api: GitHubRestIssueApi | None = GitHubRestIssueApi(token) if token else None
    if not args.dry_run and api is None:
        raise SystemExit("GH_TOKEN or GITHUB_TOKEN is required unless --dry-run is set")

    result = reconcile_heartbeat(
        raw_hb,
        api=api,
        repo=args.repo,
        issue=args.issue,
        now=args.now,
        max_age_seconds=max(1, int(args.max_age_minutes * 60)),
        dry_run=args.dry_run,
        clock=now_fn,
    )
    if args.json:
        print(json.dumps(result, sort_keys=True))
    else:
        print(f"heartbeat status={result['status']} action={result['action']} comment_id={result['comment_id']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
