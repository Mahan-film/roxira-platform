#!/usr/bin/env bash
# Hub autopilot: deterministic periodic hub loop (~5m timer), zero LLM tokens.
#   bash scripts/dev/hub_autopilot.sh [--dry-run] [--auto-fix-migrations] [--no-lock]
#
# 1. Uses flock + kill-switch ($HOME/.cache/roxira/hub_autopilot.KILL) for safe 5-minute timer runs.
# 2. Dispatches review-desk.yml selectively with `-f pr=<n>` only when no review-desk run is active
#    (`in_progress`/`queued`/`waiting`) and an open non-draft PR has missing/stale desk verdict.
# 3. Detects migration ID conflicts/stale IDs via check_migration_ids.py (dynamically checking `--open-prs`)
#    and optionally rebases + bumps migration IDs in an isolated temp worktree (0 LLM tokens),
#    skipping reserved IDs (e.g. 1789900155000 for #1740) and PRs with active OWNER-OK.
# 4. Enqueues PRs whose CI is green, MERGEABLE/CLEAN, and latest desk review says "Verdict: no blocker"
#    for the current head SHA using `gh pr edit --add-label merge-queue` + `gh pr merge --squash`
#    (fallback `--auto --squash`), while skipping PRs touching merge_gate `protected_globs` without
#    a matching `OWNER-OK #<PR> <sha7>` comment.
# 5. Prints new REPORT comments on issue 592 since the last run.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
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

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --auto-fix-migrations) AUTO_FIX_MIG=1; shift ;;
    --no-lock) NO_LOCK=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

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
echo "== hub autopilot $now (since $since)"

export REPO REPO_ROOT DRY AUTO_FIX_MIG MAX_DESK_DISPATCH RESERVED_MIG_IDS MERGE_GATE_CFG MERGE_GATE_EXAMPLE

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
BLOCK_LABELS = {"needs-human", "do-not-merge"}
ACTIVE_RUN_STATES = {"in_progress", "queued", "waiting", "pending", "requested"}


def run(cmd: list[str], cwd: Path | None = None, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, check=check)


def gh_json(args: list[str]) -> object:
    p = run(["gh", *args])
    if p.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:4])} failed: {p.stderr.strip()}")
    return json.loads(p.stdout or "null")


def load_protected_globs() -> list[str]:
    for cfg in (MERGE_GATE_CFG, MERGE_GATE_EXAMPLE):
        if cfg.is_file():
            data = tomllib.loads(cfg.read_text(encoding="utf-8"))
            globs = data.get("protected_globs")
            if isinstance(globs, list):
                return [str(g) for g in globs]
    return []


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


def has_owner_ok(pr_num: int, head_sha: str, comments: list[dict]) -> bool:
    head_low = head_sha.lower()
    for c in comments:
        body = str(c.get("body") or "")
        for m in OWNER_OK_RE.finditer(body):
            if int(m.group("n")) == pr_num and head_low.startswith(m.group("sha").lower()):
                return True
    return False


def desk_verdict(head_sha: str, comments: list[dict]) -> str:
    desk = [c for c in comments if str(c.get("body") or "").startswith("Cross-family")]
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


def enqueue_pr(pr_num: int, label_prefix: str = "") -> None:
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


def main() -> int:
    protected = load_protected_globs()
    supports_open_prs = check_migration_ids_supports_open_prs()
    if (REPO_ROOT / ".git").exists() and os.environ.get("HUB_NO_GIT_FETCH", "0") != "1":
        run(["git", "fetch", "origin", "main", "--quiet"], cwd=REPO_ROOT)
    main_ids = origin_main_migration_ids()
    newest_main = max(main_ids) if main_ids else ""

    prs = gh_json([
        "pr", "list", "--repo", REPO, "--state", "open", "--limit", "60", "--json",
        "number,title,isDraft,headRefName,files",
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
        title = str(pr.get("title") or "")
        if re.search(r"needs owner|^WIP", title, re.IGNORECASE):
            continue
        n = int(pr["number"])
        head_ref = str(pr.get("headRefName") or "")
        file_paths = [str(f.get("path") or "") for f in (pr.get("files") or [])]

        view = gh_json([
            "pr", "view", str(n), "--repo", REPO, "--json",
            "headRefOid,comments,statusCheckRollup,mergeable,mergeStateStatus,autoMergeRequest,labels,files",
        ])
        if not isinstance(view, dict):
            continue
        head_sha = str(view.get("headRefOid") or "")
        comments = view.get("comments") or []
        rollup = view.get("statusCheckRollup") or []
        mergeable = str(view.get("mergeable") or "")
        merge_state = str(view.get("mergeStateStatus") or "")
        auto_merge = view.get("autoMergeRequest") is not None
        labels = {str(lbl.get("name") or "").lower() for lbl in (view.get("labels") or [])}
        if not file_paths:
            file_paths = [str(f.get("path") or "") for f in (view.get("files") or [])]

        if labels & BLOCK_LABELS:
            print(f"held     #{n} (label)")
            continue

        bad = bad_checks(rollup)

        if head_ref.startswith("relay/") and file_paths and all(
            re.match(r"^data/legal/staged/[^/]+\.jsonl$", p) for p in file_paths
        ):
            if not bad and mergeable == "MERGEABLE" and not auto_merge and "merge-queue" not in labels:
                enqueue_pr(n, "relay ")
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
            if has_owner_ok(n, head_sha, comments):
                print(f"migration-conflict #{n} (skipped auto-fix: OWNER-OK active)")
            elif AUTO_FIX_MIG and not DRY:
                auto_fix_pr_migrations(n, head_ref, main_ids, other_open_ids, supports_open_prs)
            else:
                print(f"would fix-migration #{n} (next_id={suggested}, open_prs_flag={supports_open_prs})")
            continue

        verdict = desk_verdict(head_sha, comments)

        if verdict in ("none", "stale") and not desk_busy and dispatched < MAX_DESK_DISPATCH:
            if DRY:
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
            if hits and not has_owner_ok(n, head_sha, comments):
                print(f"needs-owner-ok #{n} {head_sha[:7]} ({hits[0]})")
            else:
                enqueue_pr(n)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
PY_HUB_AUTOPILOT

echo "== new reports on 592"
gh api "repos/$REPO/issues/592/comments" --paginate \
  --jq ".[] | select(.created_at > \"$since\") | select(.body|startswith(\"REPORT\")) | \"\(.created_at[0:16]) \(.html_url) \(.body|split(\"\n\")[0])\"" || true
[ "$DRY" -eq 1 ] || echo "$now" > "$STATE"
