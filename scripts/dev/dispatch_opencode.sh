#!/usr/bin/env bash
# dispatch_opencode.sh - run ONE scoped task through OpenCode headless, in a
# given git worktree, with a chosen cheap/local-Bifrost model, then print the diff.
#
# The hub (or owner) reviews the diff and decides; this script NEVER commits,
# pushes, or touches anything outside the worktree (OpenCode's `build` agent in
# the repo's opencode.json denies git push, curl, ssh, rm -rf, .env reads).
#
# Usage:
#   scripts/dev/dispatch_opencode.sh -w <worktree> -p "<task prompt>" [options]
#   scripts/dev/dispatch_opencode.sh -w <worktree> -F task.md [options]
#
# Options:
#   -w DIR             git worktree to run in (required; must NOT be main/master)
#   -p TEXT            task prompt (or -F FILE to read it from a file)
#   -m MODEL           provider/model (default: openrouter/<executor> or pool/<bifrost_executor> with --via-bifrost)
#   -R ROLE            take the model from a config/models.yaml role (default: executor, or bifrost_executor with --via-bifrost)
#   --via-bifrost      route through local Bifrost gateway (`pool/<id>`, default :4010/v1 -> :4000/v1; no Groq)
#   -a AGENT           opencode agent (default: build)
#   -t SECS            timeout (default 600)
#   -o DIR             where to save the task log, diff, and local review (default: $TMPDIR/dispatch_opencode)
#   --local-review     run preflight local review_desk.py --diff-file via local Bifrost before commit/push
#   --review-model ID  comma-separated model ID(s) override for --local-review
#   --fail-on-blocker  with --local-review, exit 4 if Verdict: blocker
#   --public           REQUIRED only when the model id is a free tier (`:free` or `*-free`)
#   --dry-run          print the command(s) that would run and exit
#
# Exit codes: 0 diff produced (and local-review passed if enabled), 1 agent ran but made no change,
#             2 usage/safety error, 3 opencode/gateway/review failed or timed out,
#             4 local-review reported Verdict: blocker (with --fail-on-blocker).
# Secrets: read from ~/Secrets/roxira/roxira.env and ~/Secrets/roxira/llm-gateway.env into env only;
#          never printed.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MODEL=""; ROLE=""; AGENT="build"; TMO=600
WT=""; PROMPT=""; PFILE=""; OUT="${TMPDIR:-/tmp}/dispatch_opencode"; PUBLIC=0; DRY=0
VIA_BIFROST=0; LOCAL_REVIEW=0; REVIEW_MODEL=""; FAIL_ON_BLOCKER=0

while [ $# -gt 0 ]; do
  case "$1" in
    -w) WT="$2"; shift 2;; -p) PROMPT="$2"; shift 2;; -F) PFILE="$2"; shift 2;;
    -m) MODEL="$2"; shift 2;; -R) ROLE="$2"; shift 2;; -a) AGENT="$2"; shift 2;; -t) TMO="$2"; shift 2;;
    -o) OUT="$2"; shift 2;; --public) PUBLIC=1; shift;; --dry-run) DRY=1; shift;;
    --via-bifrost) VIA_BIFROST=1; shift;;
    --local-review) LOCAL_REVIEW=1; shift;;
    --review-model) REVIEW_MODEL="$2"; shift 2;;
    --fail-on-blocker) FAIL_ON_BLOCKER=1; shift;;
    -h|--help) sed -n '2,36p' "$0"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 2;;
  esac
done

if [ -z "$MODEL" ]; then
  if [ "$VIA_BIFROST" = 1 ]; then
    ROLE="${ROLE:-bifrost_executor}"
    MODEL="$(python3 "$HERE/model_for.py" "$ROLE" --prefix pool)" || { echo "cannot resolve model for role '$ROLE' from config/models.yaml" >&2; exit 2; }
  else
    ROLE="${ROLE:-executor}"
    MODEL="$(python3 "$HERE/model_for.py" "$ROLE" --prefix openrouter)" || { echo "cannot resolve model for role '$ROLE' from config/models.yaml" >&2; exit 2; }
  fi
fi
[ -n "$WT" ] || { echo "-w <worktree> is required" >&2; exit 2; }
[ -n "$PFILE" ] && PROMPT="$(cat "$PFILE")"
[ -n "$PROMPT" ] || { echo "-p <prompt> or -F <file> is required" >&2; exit 2; }
WT="$(cd "$WT" 2>/dev/null && pwd)" || { echo "worktree not found" >&2; exit 2; }
git -C "$WT" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "$WT is not a git worktree" >&2; exit 2; }

# Safety: refuse to run in a checkout whose branch is main/master.
BR="$(git -C "$WT" rev-parse --abbrev-ref HEAD)"
case "$BR" in main|master|HEAD) echo "refusing to run on branch '$BR': create a worktree branch first (git worktree add --no-track -b tmp/x .wt/x origin/main)" >&2; exit 2;; esac

# Never route Groq through this script (Groq excluded by owner policy).
case "$MODEL" in
  groq/*|pool/groq/*)
    echo "refusing Groq model '$MODEL': Groq is disabled; use --via-bifrost (Mistral/OpenRouter via local Bifrost)" >&2
    exit 2;;
esac

# Require --public ONLY for genuinely free-tier models (never for paid pool/mistral/* or pool/openrouter-paid/*).
case "$MODEL" in
  *:free*|*openrouter/free*|*-free|*-free/*)
    [ "$PUBLIC" = 1 ] || { echo "model '$MODEL' is a free tier (may log/train on prompts). Re-run with --public ONLY if the task touches public-repo content, never customer/case data." >&2; exit 2; };;
esac

command -v opencode >/dev/null || { echo "opencode not installed" >&2; exit 2; }

ENV_FILE="${ROXIRA_ENV_FILE:-$HOME/Secrets/roxira/roxira.env}"
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
GW_FILE="${LLM_GATEWAY_ENV_FILE:-$HOME/Secrets/roxira/llm-gateway.env}"
if [ -f "$GW_FILE" ]; then set -a; . "$GW_FILE"; set +a; fi

# Resolve local Bifrost gateway URL (no legacy :4181 tunnel dependency).
# Priority: BIFROST_BASE_URL -> LLM_GATEWAY_URL -> live :4010/v1 -> live :4000/v1 -> default :4010/v1
resolve_bifrost_url() {
  if [ -n "${BIFROST_BASE_URL:-}" ]; then
    printf '%s' "$BIFROST_BASE_URL"; return 0
  fi
  if [ -n "${LLM_GATEWAY_URL:-}" ]; then
    printf '%s' "$LLM_GATEWAY_URL"; return 0
  fi
  if [ "$DRY" != 1 ]; then
    if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:4010/health 2>/dev/null || echo 000)" = "200" ]; then
      printf '%s' "http://127.0.0.1:4010/v1"; return 0
    fi
    if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:4000/health 2>/dev/null || echo 000)" = "200" ]; then
      printf '%s' "http://127.0.0.1:4000/v1"; return 0
    fi
  fi
  printf '%s' "http://127.0.0.1:4010/v1"
}

bifrost_is_healthy() {
  local base="${1%/}"
  local root="${base%/v1}"
  local key="${2:-}"
  local code
  code="$(curl -s -m 4 -o /dev/null -w '%{http_code}' "${root}/health" 2>/dev/null || echo 000)"
  [ "$code" = "200" ] && return 0
  code="$(curl -s -m 4 -o /dev/null -w '%{http_code}' "${root}/health/liveliness" 2>/dev/null || echo 000)"
  [ "$code" = "200" ] && return 0
  if [ -n "$key" ]; then
    code="$(curl -s -m 4 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${key}" "${base}/models" 2>/dev/null || echo 000)"
    [ "$code" = "200" ] && return 0
  fi
  return 1
}

export BIFROST_BASE_URL="$(resolve_bifrost_url)"
export LLM_GATEWAY_URL="$BIFROST_BASE_URL"
export LLM_GATEWAY_KEY="${BIFROST_API_KEY:-${LLM_GATEWAY_KEY:-}}"
export BIFROST_API_KEY="$LLM_GATEWAY_KEY"

case "$MODEL" in
  pool/*)
    [ -n "${LLM_GATEWAY_KEY:-}" ] || { echo "BIFROST_API_KEY / LLM_GATEWAY_KEY not set (set in $GW_FILE)" >&2; exit 2; }
    if [ "$DRY" != 1 ] && ! bifrost_is_healthy "$BIFROST_BASE_URL" "$LLM_GATEWAY_KEY"; then
      echo "local Bifrost gateway unreachable at $BIFROST_BASE_URL (checked /health, /health/liveliness, /v1/models on :4010/:4000)" >&2
      exit 3
    fi;;
  openrouter/*) [ -n "${OPENROUTER_API_KEY:-}" ] || { echo "OPENROUTER_API_KEY not set" >&2; exit 2; };;
  mistral/*)    [ -n "${MISTRAL_API_KEY:-}" ] || { echo "MISTRAL_API_KEY not set" >&2; exit 2; };;
  omniroute/*)  export OMNIROUTE_OPENCODE_KEY="${OMNIROUTE_OPENCODE_KEY:-${OMNIROUTE_API_KEY:-}}"
                [ -n "${OMNIROUTE_API_KEY:-}" ] || { echo "OMNIROUTE_API_KEY not set" >&2; exit 2; }
                export OMNIROUTE_BASE_URL="${OMNIROUTE_BASE_URL:-http://127.0.0.1:20128/v1}";;
esac

# Preflight: OpenRouter answers 403 to blocked egress IPs without VPN.
case "$MODEL" in openrouter/*)
  _code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://openrouter.ai/api/v1/models 2>/dev/null || true)"
  if [ "$_code" = "403" ] && [ "$DRY" != 1 ]; then
    echo "OpenRouter returns 403 for this machine's IP (blocked egress). Use --via-bifrost to route through local Bifrost." >&2
    exit 3
  fi;;
esac

mkdir -p "$OUT"; STAMP="$(date +%Y%m%d-%H%M%S)"; TAG="$(basename "$WT")-$STAMP"
LOG="$OUT/$TAG.log"; DIFF="$OUT/$TAG.diff"; REVIEW_OUT="$OUT/$TAG.review.md"
BASE_SHA="$(git -C "$WT" rev-parse HEAD)"

CMD=(opencode run --dir "$WT" --agent "$AGENT" --model "$MODEL" --format default "$PROMPT")
AUTHOR_FAM="$(python3 -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("c",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.family(sys.argv[2]))' "$HERE/check_reviewer_family.py" "$MODEL" 2>/dev/null || true)"

REVIEW_CMD=(python3 "$HERE/review_desk.py" --diff-file "$DIFF" --gateway-url "$BIFROST_BASE_URL" --max-tokens "${LOCAL_REVIEW_MAX_TOKENS:-4096}")
[ -n "$AUTHOR_FAM" ] && REVIEW_CMD+=(--author-family "$AUTHOR_FAM")
[ -n "$REVIEW_MODEL" ] && REVIEW_CMD+=(--gateway-models "$REVIEW_MODEL")
[ "$FAIL_ON_BLOCKER" = 1 ] && REVIEW_CMD+=(--fail-on-blocker)

if [ "$DRY" = 1 ]; then
  printf 'BIFROST_BASE_URL=%q ' "$BIFROST_BASE_URL"
  printf 'cd %q && ' "$WT"
  printf '%q ' "${CMD[@]}"
  echo
  if [ "$LOCAL_REVIEW" = 1 ]; then
    printf '[local-review] '
    printf '%q ' "${REVIEW_CMD[@]}"
    echo
  fi
  exit 0
fi

# macOS has no `timeout`; use gtimeout if present, else perl alarm.
run_with_timeout() {
  if command -v timeout >/dev/null; then timeout "$TMO" "$@"
  elif command -v gtimeout >/dev/null; then gtimeout "$TMO" "$@"
  else perl -e 'alarm shift; exec @ARGV' "$TMO" "$@"; fi
}

echo "[dispatch] worktree=$WT branch=$BR base=${BASE_SHA:0:8} model=$MODEL gateway=$BIFROST_BASE_URL agent=$AGENT timeout=${TMO}s" >&2
( cd "$WT" && run_with_timeout "${CMD[@]}" ) >"$LOG" 2>&1
RC=$?
echo "[dispatch] opencode exit=$RC log=$LOG" >&2

# Make new (untracked) files show up in the diff without staging content.
git -C "$WT" add -N . >/dev/null 2>&1 || true
git -C "$WT" diff --no-color "$BASE_SHA" >"$DIFF"
STAT="$(git -C "$WT" diff --stat "$BASE_SHA" | tail -1)"
# Drop the intent-to-add entries again so the worktree index is left as we found it.
git -C "$WT" reset -q >/dev/null 2>&1 || true

if [ "$RC" -ne 0 ] && [ ! -s "$DIFF" ]; then echo "[dispatch] FAILED (rc=$RC), no diff. See $LOG" >&2; tail -n 15 "$LOG" >&2; exit 3; fi
if [ ! -s "$DIFF" ]; then echo "[dispatch] agent made no changes. See $LOG" >&2; exit 1; fi

echo "[dispatch] diff saved: $DIFF  (${STAT:-no stat})" >&2
echo "[dispatch] NOT committed. Review, then: git -C '$WT' add -A && git -C '$WT' commit, or git -C '$WT' checkout -- . to discard." >&2
cat "$DIFF"

REVIEW_RC=0
if [ "$LOCAL_REVIEW" = 1 ]; then
  echo "[dispatch] running preflight local-review-desk via $BIFROST_BASE_URL (skip author family: ${AUTHOR_FAM:-none})" >&2
  "${REVIEW_CMD[@]}" >"$REVIEW_OUT" 2>"$REVIEW_OUT.stderr"
  REVIEW_RC=$?
  cat "$REVIEW_OUT.stderr" >&2
  echo "[dispatch] local-review saved: $REVIEW_OUT (rc=$REVIEW_RC)" >&2
  if [ "$REVIEW_RC" -eq 4 ]; then
    echo "[dispatch] BLOCKED by local-review-desk (see $REVIEW_OUT)" >&2
    exit 4
  elif [ "$REVIEW_RC" -ne 0 ]; then
    echo "[dispatch] local-review-desk error (rc=$REVIEW_RC)" >&2
    exit 3
  fi
fi

[ "$RC" -ne 0 ] && exit 3
exit 0
