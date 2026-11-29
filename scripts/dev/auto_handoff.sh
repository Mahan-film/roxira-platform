#!/usr/bin/env bash
# Model-free handoff: print a compact state block to stdout for a new or compacted session.
#   1. branch and the count of uncommitted files
#   2. live facts from GitHub (scripts/dev/live_state.py: main, CI, open PRs, merge queue,
#      box runners/heartbeat, newest hub notes); time-limited, failures ignored
#   3. docs/STATE.md (curated current truth, first 60 lines)
#   4. the newest entry of docs/progress.md (the session journal)
# Used as the Claude Code SessionStart hook (startup, resume, compact). Any agent or tool
# (Antigravity, OpenCode, a person) can run it by hand: bash scripts/dev/auto_handoff.sh
# Add --all to also probe production and the public domains (Mac hub only).
# It never fails: it always exits 0.

set -u

root="${CLAUDE_PROJECT_DIR:-}"
if [ -z "$root" ]; then
  root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
cd "$root" 2>/dev/null || exit 0

LIVE_TIMEOUT="${AUTO_HANDOFF_TIMEOUT:-25}"

# macOS has no `timeout`; perl's alarm kills the child after N seconds.
run_limited() {
  perl -e 'alarm shift; exec @ARGV' "$LIVE_TIMEOUT" "$@"
}

echo "=== auto handoff (no model call) ==="
branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
changes="$(git status --short 2>/dev/null | wc -l | tr -d ' ')"
echo "branch: $branch; uncommitted files: ${changes:-unknown}"

if command -v python3 >/dev/null 2>&1 && command -v perl >/dev/null 2>&1 && [ -f scripts/dev/live_state.py ]; then
  run_limited python3 scripts/dev/live_state.py "$@" 2>/dev/null || echo "(live state unavailable: gh offline or timed out)"
else
  echo "(live state skipped: python3/perl missing)"
fi

echo "--- docs/STATE.md (first 60 lines; live facts above win) ---"
if [ -f docs/STATE.md ]; then
  head -n 60 docs/STATE.md
else
  echo "(docs/STATE.md not found)"
fi

echo "--- newest docs/progress.md entry ---"
if [ -f docs/progress.md ]; then
  awk '/^## 20[0-9][0-9]-/{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' docs/progress.md | head -n 25
fi
echo "=== end auto handoff ==="
exit 0
