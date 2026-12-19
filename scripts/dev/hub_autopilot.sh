#!/usr/bin/env bash
# Hub autopilot: deterministic periodic hub loop (~5m timer), zero LLM tokens.
#   bash scripts/dev/hub_autopilot.sh [--dry-run] [--maintenance-only]
#     [--no-merge] [--no-dispatch] [--allow-merge] [--allow-dispatch]
#     [--auto-fix-migrations] [--no-lock]
#
# Safe-by-default: merging and review-desk dispatch default to OFF (HUB_NO_MERGE=1,
# HUB_NO_DISPATCH=1) so hub_autopilot never races roxira-merge-gate.service unless
# explicitly enabled with --allow-merge / --allow-dispatch.
#
# 1. Uses flock + kill-switch ($HOME/.cache/roxira/hub_autopilot.KILL) and checks merge-gate PAUSE.
# 2. Filters draft, owner-held title, and block-labeled PRs from `gh pr list` BEFORE `gh pr view`.
# 3. Validates OWNER-OK and Cross-family comments via REST numeric `user.id` (matching merge_gate.py).
# 4. Optionally dispatches review-desk.yml (--allow-dispatch) and enqueues clean PRs (--allow-merge).
# 5. Optionally bumps conflicting migration IDs (--auto-fix-migrations; disabled by --maintenance-only).
# 6. Prints new REPORT comments on issue 592 since the last run.
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
REPO="${ROXIRA_REPO:-Mahan-film/roxira-platform}"
STATE="${HUB_AUTOPILOT_STATE:-$HOME/.cache/roxira/hub_autopilot.last}"
LOCK_FILE="${HUB_AUTOPILOT_LOCK:-$HOME/.cache/roxira/hub_autopilot.lock}"
KILL_FILE="${HUB_AUTOPILOT_KILL:-$HOME/.cache/roxira/hub_autopilot.KILL}"
MAX_DESK_DISPATCH="${HUB_MAX_DESK_DISPATCH:-3}"
RESERVED_MIG_IDS="${HUB_RESERVED_MIGRATION_IDS:-1789900155000}"
MERGE_GATE_CFG="${MERGE_GATE_CONFIG:-$HOME/.config/roxira-merge-gate/merge_gate.toml}"
MERGE_GATE_EXAMPLE="${MERGE_GATE_EXAMPLE_CONFIG:-$REPO_ROOT/scripts/ops/ci_box/merge_gate/merge_gate.example.toml}"

DRY=0
AUTO_FIX_MIG="${HUB_AUTO_FIX_MIGRATIONS:-0}"
NO_LOCK=0
MAINTENANCE_ONLY="${HUB_MAINTENANCE_ONLY:-0}"
NO_MERGE="${HUB_NO_MERGE:-1}"
NO_DISPATCH="${HUB_NO_DISPATCH:-1}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --maintenance-only) MAINTENANCE_ONLY=1; NO_MERGE=1; NO_DISPATCH=1; shift ;;
    --no-merge) NO_MERGE=1; shift ;;
    --no-dispatch) NO_DISPATCH=1; shift ;;
    --allow-merge) NO_MERGE=0; shift ;;
    --allow-dispatch) NO_DISPATCH=0; shift ;;
    --auto-fix-migrations) AUTO_FIX_MIG=1; shift ;;
    --no-lock) NO_LOCK=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ "$MAINTENANCE_ONLY" -eq 1 ]; then
  NO_MERGE=1
  NO_DISPATCH=1
  AUTO_FIX_MIG=0
fi

mkdir -p "$(dirname "$STATE")" "$(dirname "$LOCK_FILE")"

if [ -f "$KILL_FILE" ]; then
  echo "== hub autopilot paused (kill-switch present: $KILL_FILE)"
  exit 0
fi

if [ "$NO_LOCK" -eq 0 ] && command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "== hub autopilot already running (lock busy: $LOCK_FILE)"
    exit 0
  fi
fi

since=$(cat "$STATE" 2>/dev/null || date -u -d '-1 day' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-1d +%Y-%m-%dT%H:%M:%SZ)
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
echo "== hub autopilot $now (since $since, maintenance=$MAINTENANCE_ONLY, no_merge=$NO_MERGE, no_dispatch=$NO_DISPATCH)"

export REPO REPO_ROOT DRY AUTO_FIX_MIG MAINTENANCE_ONLY NO_MERGE NO_DISPATCH
export MAX_DESK_DISPATCH RESERVED_MIG_IDS MERGE_GATE_CFG MERGE_GATE_EXAMPLE since

python3 - <<'PY_HUB_AUTOPILOT'
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

REPO = os.environ["REPO"]
REPO_ROOT = Path(os.environ["REPO_ROOT"])
DRY = os.environ.get("DRY", "0") == "1"
AUTO_FIX_MIG = os.environ.get("AUTO_FIX_MIG", "0") == "1"
MAINTENANCE_ONLY = os.environ.get("MAINTENANCE_ONLY", "0") == "1"
NO_MERGE = os.environ.get("NO_MERGE", "1") == "1"
NO_DISPATCH = os.environ.get("NO_DISPATCH", "1") == "1"
SINCE = os.environ.get("since", "")
MAX_DESK_DISPATCH = max(0, int(os.environ.get("MAX_DESK_DISPATCH", "3")))
RESERVED_IDS = {
    x.strip()
    for x in os.environ.get("RESERVED_MIG_IDS", "1789900155000").split(",")
    if x.strip().isdigit()
}
MERGE_GATE_CFG = Path(os.environ["MERGE_GATE_CFG"]).expanduser()
MERGE_GATE_EXAMPLE = Path(os.environ["MERGE_GATE_EXAMPLE"]).expanduser()

MIG_DIR = "output_apps/enterprise_hub/migrations"
MIG_RE = re.compile(r"^output_apps/enterprise_hub/migrations/(\d{13})-([A-Za-z0-9_]+)\.ts$")
OWNER_OK_RE = re.compile(
    r"^OWNER-OK\s+#(?P<n>\d+)\s+(?P<sha>[0-9a-fA-F]{7,40})\s*$",
    re.MULTILINE | re.IGNORECASE,
)
DEFAULT_BLOCK_LABELS = {"needs-human", "do-not-merge"}
BLOCK_LABELS = DEFAULT_BLOCK_LABELS
DEFAULT_BLOCK_TITLE_MARKERS = ("[needs owner]",)
DEFAULT_REVIEW_AUTHORS = {"github-actions[bot]"}
ACTIVE_RUN_STATES = {"in_progress", "queued", "waiting", "pending", "requested"}


def run(cmd: list[str], cwd: Path | None = None, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, check=check)


def gh_json(args: list[str]) -> object:
    p = run(["gh", *args])
    if p.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:4])} failed: {p.stderr.strip()}")
    return json.loads(p.stdout or "null")


def _parse_int_id_env(name: str) -> set[int] | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    tokens = [x.strip() for x in raw.split(",") if x.strip()]
    if not tokens or any(not tok.isdigit() or int(tok) <= 0 for tok in tokens):
        raise ValueError(f"{name} contains invalid integer ID(s): {raw!r}")
    return {int(tok) for tok in tokens}


def _decode_json_stream(raw: str) -> list[dict]:
    """Decode one JSON array or concatenated arrays returned by `gh api --paginate`."""
    raw = raw.strip()
    if not raw:
        return []
    dec = json.JSONDecoder()
    idx = 0
    out: list[dict] = []
    while idx < len(raw):
        while idx < len(raw) and raw[idx].isspace():
            idx += 1
        if idx >= len(raw):
            break
        obj, idx = dec.raw_decode(raw, idx)
        if isinstance(obj, list):
            out.extend(x for x in obj if isinstance(x, dict))
        elif isinstance(obj, dict):
            out.append(obj)
    return out


def fetch_issue_comments(issue_num: int) -> list[dict] | None:
    """Fetch REST issue comments (includes numeric `user.id`). Returns None on API error."""
    p = run(["gh", "api", f"repos/{REPO}/issues/{issue_num}/comments", "--paginate"])
    if p.returncode != 0:
        print(f"WARN could not fetch REST comments for #{issue_num}: {p.stderr.strip()[:120]}")
        return None
    try:
        return _decode_json_stream(p.stdout or "")
    except ValueError:
        print(f"WARN unparsable REST comments for #{issue_num}")
        return None


def load_gate_policy() -> dict:
    data: dict = {}
    for cfg in (MERGE_GATE_CFG, MERGE_GATE_EXAMPLE):
        if cfg.is_file():
            loaded = tomllib.loads(cfg.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
                break

    protected_globs = [str(g) for g in (data.get("protected_globs") or []) if isinstance(g, str)]
    block_labels = {
        str(x).lower() for x in (data.get("block_labels") or sorted(DEFAULT_BLOCK_LABELS))
    }
    block_title_markers = tuple(
        str(x).lower() for x in (data.get("block_title_markers") or list(DEFAULT_BLOCK_TITLE_MARKERS))
    )
    owner_ids_env = _parse_int_id_env("HUB_OWNER_APPROVER_IDS")
    owner_key_present = "owner_approver_ids" in data
    if owner_ids_env is not None:
        owner_ids = owner_ids_env
        owner_ids_source = "env"
    elif owner_key_present:
        raw_owner_ids = data["owner_approver_ids"]
        if not isinstance(raw_owner_ids, list):
            raise ValueError("owner_approver_ids in merge_gate config must be a list of integers")
        owner_ids = {int(x) for x in raw_owner_ids if isinstance(x, int) and not isinstance(x, bool)}
        # Intentional fail-closed default per merge_gate.example.toml:
        # `owner_approver_ids = []` refuses protected-path auto-merge.
        owner_ids_source = "config_empty" if not owner_ids else "config"
    else:
        owner_ids = set()
        owner_ids_source = "missing"
    rev_ids_env = _parse_int_id_env("HUB_REVIEW_AUTHOR_IDS")
    review_author_ids = (
        rev_ids_env
        if rev_ids_env is not None
        else {int(x) for x in (data.get("review_comment_author_ids") or []) if isinstance(x, int) and not isinstance(x, bool)}
    )
    review_authors = {
        str(x) for x in (data.get("review_comment_authors") or sorted(DEFAULT_REVIEW_AUTHORS))
    }
    env_pause = os.environ.get("MERGE_GATE_PAUSE_FILE", "").strip()
    if env_pause:
        pause_file = Path(env_pause).expanduser()
    else:
        state_dir = str(data.get("state_dir") or "~/.local/state/roxira-merge-gate")
        pause_file = Path(state_dir).expanduser() / "PAUSE"

    return {
        "protected_globs": protected_globs,
        "block_labels": block_labels,
        "block_title_markers": block_title_markers,
        "owner_approver_ids": owner_ids,
        "owner_approver_ids_source": owner_ids_source,
        "review_author_ids": review_author_ids,
        "review_authors": review_authors,
        "pause_file": pause_file,
    }


def glob_to_regex(pat: str) -> re.Pattern[str]:
    # Matches merge_gate.py semantics: `**` crosses `/`, `*` stays within one path segment.
    i, n = 0, len(pat)
    out = ["^"]
    while i < n:
        if pat[i : i + 3] == "**/":
            out.append("(?:.+/)?")
            i += 3
        elif pat[i : i + 2] == "**":
            out.append(".*")
            i += 2
        elif pat[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pat[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pat[i]))
            i += 1
    out.append("$")
    return re.compile("".join(out))


def protected_hits(paths: list[str], globs: list[str]) -> list[str]:
    compiled = [glob_to_regex(g) for g in globs]
    return [p for p in paths if any(rx.match(p) for rx in compiled)]


def is_review_author(comment: dict, policy: dict) -> bool:
    user = comment.get("user") or {}
    if not isinstance(user, dict):
        return False
    author_ids: set[int] = policy.get("review_author_ids") or set()
    if author_ids:
        uid = user.get("id")
        return isinstance(uid, int) and not isinstance(uid, bool) and uid in author_ids
    login = str(user.get("login") or "")
    return bool(login) and login in (policy.get("review_authors") or DEFAULT_REVIEW_AUTHORS)


def has_owner_ok(pr_num: int, head_sha: str, comments: list[dict], policy: dict | None = None) -> bool:
    """Fail-closed OWNER-OK verification requiring REST numeric `user.id` in owner_approver_ids."""
    pol = policy if policy is not None else {}
    owner_ids: set[int] = pol.get("owner_approver_ids") or set()
    if not owner_ids:
        src = pol.get("owner_approver_ids_source", "missing")
        if src == "config_empty":
            print(
                f"ERROR #{pr_num}: owner_approver_ids = [] intentionally refuses protected-path auto-merge "
                "(set HUB_OWNER_APPROVER_IDS or populate owner_approver_ids to allow)",
                file=sys.stderr,
            )
        else:
            print(
                f"ERROR #{pr_num}: owner_approver_ids key is missing from config and HUB_OWNER_APPROVER_IDS is unset; "
                "failing closed on OWNER-OK",
                file=sys.stderr,
            )
        return False
    head_low = head_sha.lower()
    for c in comments:
        user = c.get("user") or {}
        if not isinstance(user, dict):
            continue
        uid = user.get("id")
        if not isinstance(uid, int) or isinstance(uid, bool) or uid not in owner_ids:
            continue
        body = str(c.get("body") or "")
        for m in OWNER_OK_RE.finditer(body):
            if int(m.group("n")) == pr_num and head_low.startswith(m.group("sha").lower()):
                return True
    return False


def desk_verdict(head_sha: str, comments: list[dict], policy: dict | None = None) -> str:
    pol = (
        policy
        if policy is not None
        else {"review_author_ids": set(), "review_authors": DEFAULT_REVIEW_AUTHORS}
    )
    desk = [
        c
        for c in comments
        if is_review_author(c, pol) and str(c.get("body") or "").startswith("Cross-family")
    ]
    if not desk:
        return "none"
    body = str(desk[-1].get("body") or "")
    if head_sha not in body:
        return "stale"
    return "ok" if "Verdict: no blocker" in body else "blocker"


def bad_checks(rollup: list[dict]) -> list[str]:
    bad = []
    for c in rollup:
        state = str(c.get("conclusion") or c.get("state") or c.get("status") or "").upper()
        if state not in ("SUCCESS", "SKIPPED", "NEUTRAL"):
            bad.append(str(c.get("name") or c.get("context") or "unknown"))
    return bad


def check_migration_ids_supports_open_prs() -> bool:
    script = REPO_ROOT / "scripts/dev/check_migration_ids.py"
    if not script.is_file():
        return False
    p = run([sys.executable, str(script), "--help"])
    return "--open-prs" in (p.stdout + p.stderr)


def origin_main_migration_ids() -> set[str]:
    p = run(["git", "ls-tree", "--name-only", "origin/main", MIG_DIR + "/"], cwd=REPO_ROOT)
    if p.returncode != 0:
        return set()
    ids: set[str] = set()
    for line in p.stdout.splitlines():
        m = MIG_RE.match(line.strip())
        if m:
            ids.add(m.group(1))
    return ids


def next_free_migration_id(main_ids: set[str], other_open_ids: set[str]) -> str:
    all_known = main_ids | other_open_ids
    newest = max(int(x) for x in all_known) if all_known else 1789900000000
    taken = all_known | RESERVED_IDS
    cand = newest + 1000
    while str(cand) in taken:
        cand += 1000
    return str(cand)


def auto_fix_pr_migrations(
    pr_num: int,
    head_ref: str,
    main_ids: set[str],
    other_open_ids: set[str],
    supports_open_prs: bool,
) -> None:
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"hub-autopilot-mig-{pr_num}-"))
    wt_dir = tmp_dir / "wt"
    try:
        r_fetch = run(["git", "fetch", "origin", "main", head_ref], cwd=REPO_ROOT)
        if r_fetch.returncode != 0:
            print(f"WARN migration-fix #{pr_num}: git fetch failed")
            return
        r_add = run(["git", "worktree", "add", "--detach", str(wt_dir), f"origin/{head_ref}"], cwd=REPO_ROOT)
        if r_add.returncode != 0:
            print(f"WARN migration-fix #{pr_num}: worktree add failed")
            return
        r_reb = run(["git", "rebase", "origin/main"], cwd=wt_dir)
        if r_reb.returncode != 0:
            run(["git", "rebase", "--abort"], cwd=wt_dir)
            print(f"migration-rebase-conflict #{pr_num} (lane fixes it)")
            return
        mb = run(["git", "merge-base", "origin/main", "HEAD"], cwd=wt_dir, check=True).stdout.strip()
        added_raw = run(
            ["git", "diff", "--name-status", "-M", "-C", "--diff-filter=ARC", mb, "--", MIG_DIR],
            cwd=wt_dir,
            check=True,
        ).stdout.splitlines()
        added_migs = [ln.split("\t")[-1] for ln in added_raw if "\t" in ln and MIG_RE.match(ln.split("\t")[-1])]
        if not added_migs:
            print(f"migration-fix #{pr_num}: no new migrations after rebase")
            return
        newest_main = max(main_ids) if main_ids else "0" * 13
        used_ids = set(other_open_ids)
        bumped: list[tuple[str, str]] = []
        for rel in sorted(added_migs):
            m = MIG_RE.match(rel)
            if not m:
                continue
            old_id, suffix = m.group(1), m.group(2)
            if old_id > newest_main and old_id not in main_ids and old_id not in used_ids:
                used_ids.add(old_id)
                continue
            new_id = next_free_migration_id(main_ids, used_ids)
            used_ids.add(new_id)
            new_rel = f"{MIG_DIR}/{new_id}-{suffix}.ts"
            run(["git", "mv", rel, new_rel], cwd=wt_dir, check=True)
            grep_hits = run(["git", "grep", "-l", old_id], cwd=wt_dir).stdout.splitlines()
            for target in sorted(set(grep_hits + [new_rel])):
                tp = wt_dir / target
                if tp.is_file():
                    txt = tp.read_text(encoding="utf-8", errors="replace")
                    if old_id in txt:
                        tp.write_text(txt.replace(old_id, new_id), encoding="utf-8")
            bumped.append((old_id, new_id))
        if not bumped:
            print(f"migration-fix #{pr_num}: already clean after rebase")
            return
        chk_cmd = [sys.executable, str(wt_dir / "scripts/dev/check_migration_ids.py"), "--base", "origin/main"]
        if supports_open_prs and os.environ.get("HUB_SKIP_OPEN_PRS_CHECK", "0") != "1":
            chk_cmd.append("--open-prs")
        r_chk = run(chk_cmd, cwd=wt_dir)
        if r_chk.returncode != 0:
            print(f"WARN migration-fix #{pr_num}: check_migration_ids failed: {r_chk.stdout.strip()}")
            return
        run(["git", "add", "-A"], cwd=wt_dir, check=True)
        summary = ", ".join(f"{o}->{n}" for o, n in bumped)
        run(["git", "commit", "-m", f"chore(migrations): bump migration id ({summary}) above origin/main"], cwd=wt_dir, check=True)
        r_push = run(["git", "push", "--force-with-lease", "origin", f"HEAD:refs/heads/{head_ref}"], cwd=wt_dir)
        if r_push.returncode == 0:
            print(f"fixed-migration #{pr_num} ({summary})")
        else:
            print(f"WARN migration-fix #{pr_num}: push failed: {r_push.stderr.strip().splitlines()[-1:]}")
    finally:
        run(["git", "worktree", "remove", "--force", str(wt_dir)], cwd=REPO_ROOT)
        shutil.rmtree(tmp_dir, ignore_errors=True)


def enqueue_pr(
    pr_num: int,
    label_prefix: str = "",
    *,
    pause_file: Path | None = None,
    gate_paused: bool = False,
) -> None:
    if gate_paused or (pause_file is not None and pause_file.exists()):
        print(f"merge-gate-paused: would queue {label_prefix}#{pr_num}")
        return
    if NO_MERGE:
        print(f"no-merge: would queue {label_prefix}#{pr_num}")
        return
    if DRY:
        print(f"would queue {label_prefix}#{pr_num}")
        return
    r_lbl = run(["gh", "pr", "edit", str(pr_num), "--repo", REPO, "--add-label", "merge-queue"])
    if r_lbl.returncode != 0:
        print(f"WARN could not label merge-queue on #{pr_num}")
    r_m = run(["gh", "pr", "merge", str(pr_num), "--repo", REPO, "--squash"])
    if r_m.returncode != 0:
        r_m = run(["gh", "pr", "merge", str(pr_num), "--repo", REPO, "--auto", "--squash"])
    if r_m.returncode == 0:
        print(f"queued {label_prefix}#{pr_num}")
    else:
        print(f"WARN could not queue {label_prefix}#{pr_num}")


def print_issue_592_reports() -> None:
    print("== new reports on 592")
    comments = fetch_issue_comments(592)
    if not comments:
        return
    for c in comments:
        created = str(c.get("created_at") or "")
        body = str(c.get("body") or "")
        if created > SINCE and body.startswith("REPORT"):
            first = body.splitlines()[0] if body.splitlines() else ""
            print(f"{created[:16]} {c.get('html_url') or ''} {first}")


def main() -> int:
    policy = load_gate_policy()
    protected: list[str] = policy.get("protected_globs") or []
    block_labels: set[str] = policy.get("block_labels") or DEFAULT_BLOCK_LABELS
    block_title_markers: tuple[str, ...] = policy.get("block_title_markers") or DEFAULT_BLOCK_TITLE_MARKERS
    if policy["pause_file"].exists():
        print(f"merge-gate PAUSE active ({policy['pause_file']}): merge/enqueue disabled")

    supports_open_prs = check_migration_ids_supports_open_prs()
    if (REPO_ROOT / ".git").exists() and os.environ.get("HUB_NO_GIT_FETCH", "0") != "1":
        run(["git", "fetch", "origin", "main", "--quiet"], cwd=REPO_ROOT)
    main_ids = origin_main_migration_ids()
    newest_main = max(main_ids) if main_ids else ""

    prs = gh_json([
        "pr", "list", "--repo", REPO, "--state", "open", "--limit", "60", "--json",
        "number,title,isDraft,headRefName,files,labels",
    ])
    if not isinstance(prs, list):
        prs = []

    pr_mig_ids: dict[int, set[str]] = {}
    for pr in prs:
        mids: set[str] = set()
        for f in pr.get("files") or []:
            m = MIG_RE.match(str(f.get("path") or ""))
            if m:
                mids.add(m.group(1))
        pr_mig_ids[int(pr["number"])] = mids

    desk_busy = False
    if not NO_DISPATCH:
        desk_runs = gh_json([
            "run", "list", "--repo", REPO, "--workflow", "review-desk.yml", "--limit", "10", "--json", "status,databaseId"
        ])
        desk_busy = any(
            str(r.get("status") or "").lower() in ACTIVE_RUN_STATES
            for r in (desk_runs if isinstance(desk_runs, list) else [])
        )
        if desk_busy:
            print("desk run active (skipping workflow_dispatch)")

    print("== merge candidates")
    dispatched = 0
    for pr in prs:
        if pr.get("isDraft"):
            continue
        n = int(pr["number"])
        title = str(pr.get("title") or "")
        title_low = title.lower()
        if re.search(r"needs owner|^WIP", title, re.IGNORECASE) or any(
            m in title_low for m in block_title_markers
        ):
            print(f"held     #{n} (title)")
            continue
        list_labels = {str(lbl.get("name") or "").lower() for lbl in (pr.get("labels") or [])}
        if list_labels & block_labels:
            print(f"held     #{n} (label)")
            continue

        head_ref = str(pr.get("headRefName") or "")
        file_paths = [str(f.get("path") or "") for f in (pr.get("files") or [])]

        view = gh_json([
            "pr", "view", str(n), "--repo", REPO, "--json",
            "headRefOid,statusCheckRollup,mergeable,mergeStateStatus,autoMergeRequest,labels,files",
        ])
        if not isinstance(view, dict):
            continue
        head_sha = str(view.get("headRefOid") or "")
        rollup = view.get("statusCheckRollup") or []
        mergeable = str(view.get("mergeable") or "")
        merge_state = str(view.get("mergeStateStatus") or "")
        auto_merge = view.get("autoMergeRequest") is not None
        labels = list_labels | {str(lbl.get("name") or "").lower() for lbl in (view.get("labels") or [])}
        if not file_paths:
            file_paths = [str(f.get("path") or "") for f in (view.get("files") or [])]

        if labels & block_labels:
            print(f"held     #{n} (label)")
            continue

        bad = bad_checks(rollup)

        if head_ref.startswith("relay/") and file_paths and all(
            re.match(r"^data/legal/staged/[^/]+\.jsonl$", p) for p in file_paths
        ):
            if not bad and mergeable == "MERGEABLE" and not auto_merge and "merge-queue" not in labels:
                enqueue_pr(n, "relay ", pause_file=policy["pause_file"])
            continue

        comments = fetch_issue_comments(n)
        if comments is None:
            print(f"held     #{n} (comments-unavailable)")
            continue

        own_mids = pr_mig_ids.get(n, set())
        other_open_ids = set().union(*(v for k, v in pr_mig_ids.items() if k != n)) if len(pr_mig_ids) > 1 else set()
        mig_check_failed = any("migration ids" in b.lower() for b in bad)
        mig_id_conflict = bool(
            own_mids
            and (
                (newest_main and any(mid <= newest_main for mid in own_mids))
                or bool(own_mids & other_open_ids)
            )
        )
        if mig_check_failed or mig_id_conflict:
            suggested = next_free_migration_id(main_ids, other_open_ids)
            if has_owner_ok(n, head_sha, comments, policy):
                print(f"migration-conflict #{n} (skipped auto-fix: OWNER-OK active)")
            elif AUTO_FIX_MIG and not DRY and not MAINTENANCE_ONLY:
                auto_fix_pr_migrations(n, head_ref, main_ids, other_open_ids, supports_open_prs)
            else:
                prefix = "maintenance-only:" if MAINTENANCE_ONLY else "would"
                print(f"{prefix} fix-migration #{n} (next_id={suggested}, open_prs_flag={supports_open_prs})")
            continue

        verdict = desk_verdict(head_sha, comments, policy)

        if verdict in ("none", "stale") and not desk_busy and dispatched < MAX_DESK_DISPATCH:
            if NO_DISPATCH:
                print(f"no-dispatch: would dispatch review-desk -f pr={n} (verdict={verdict})")
            elif DRY:
                print(f"would dispatch review-desk -f pr={n} (verdict={verdict})")
            else:
                r_d = run(["gh", "workflow", "run", "review-desk.yml", "--repo", REPO, "-f", f"pr={n}"])
                if r_d.returncode == 0:
                    print(f"dispatched review-desk -f pr={n} (verdict={verdict})")
                else:
                    print(f"WARN desk dispatch failed for #{n}")
            dispatched += 1
            continue

        if verdict == "blocker":
            print(f"blocker  #{n} (lane fixes it)")
            continue

        already_queued = auto_merge or ("merge-queue" in labels)
        if not bad and verdict == "ok" and mergeable == "MERGEABLE" and merge_state == "CLEAN" and not already_queued:
            hits = protected_hits(file_paths, protected)
            if hits and not has_owner_ok(n, head_sha, comments, policy):
                print(f"needs-owner-ok #{n} {head_sha[:7]} ({hits[0]})")
            else:
                enqueue_pr(n, pause_file=policy["pause_file"])

    print_issue_592_reports()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
PY_HUB_AUTOPILOT

[ "$DRY" -eq 1 ] || echo "$now" > "$STATE"
