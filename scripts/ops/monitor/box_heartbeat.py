#!/usr/bin/env python3
"""Check the CI box heartbeat age via GitHub's repo variable API (for srv1's synthetic_check.py).

Stdlib only. When GitHub API cannot be reached or the variable is unset/malformed, returns None so
synthetic_check skips the check this round without firing a false alert.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

DEFAULT_REPO = "Mahan-film/roxira-platform"
DEFAULT_VAR = "CI_BOX_HEARTBEAT"
DEFAULT_MAX_AGE_MINUTES = 30.0
TIMEOUT_S = 10.0


def fetch_heartbeat_var(
    repo: str = DEFAULT_REPO,
    *,
    var_name: str = DEFAULT_VAR,
    token: str = "",
    api_base: str = "https://api.github.com",
    timeout: float = TIMEOUT_S,
) -> str | None:
    """Return the raw ``CI_BOX_HEARTBEAT`` string from GitHub Actions variables, or None on error."""
    url = f"{api_base.rstrip('/')}/repos/{repo}/actions/variables/{var_name}"
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "roxira-srv1-box-heartbeat-monitor",
    }
    tok = token or os.environ.get("MONITOR_GH_TOKEN") or os.environ.get("GH_TOKEN") or ""
    if tok:
        headers["Authorization"] = f"Bearer {tok}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except (OSError, urllib.error.URLError, ValueError):
        return None
    value = payload.get("value") if isinstance(payload, dict) else None
    return value if isinstance(value, str) else None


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


def check_box_heartbeat(
    repo: str = DEFAULT_REPO,
    max_age_min: float = DEFAULT_MAX_AGE_MINUTES,
    now: float | None = None,
    fetch=None,
) -> tuple[bool, str] | None:
    """Return ``(ok, detail)``, or None when GitHub API / value is unavailable (skip this round)."""
    raw = (fetch or fetch_heartbeat_var)(repo)
    if raw is None:
        return None
    parsed = parse_heartbeat(raw)
    if parsed is None:
        return None
    epoch, light, docker = parsed
    cur = time.time() if now is None else float(now)
    age_s = max(0.0, cur - float(epoch))
    age_min = age_s / 60.0
    hb_utc = datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if age_s <= max_age_min * 60.0:
        return True, f"fresh ({age_min:.1f}m old, at {hb_utc}, light={light}, docker={docker})"
    return False, f"stale for {age_min:.1f}m since {hb_utc} (limit {max_age_min:.0f}m, light={light}, docker={docker})"
