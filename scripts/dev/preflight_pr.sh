#!/usr/bin/env bash
# Unified pre-push PR gate tailored to changed files:
#   bash scripts/dev/preflight_pr.sh [--base <git-ref>] [--no-local-review]
#     [--dry-run] [--gateway-url <url>] [--chunk-chars <n>]
set -euo pipefail

BASE_REF="origin/main"
DO_LOCAL_REVIEW=1
DRY_RUN=0
GATEWAY_URL="${BIFROST_BASE_URL:-${LLM_GATEWAY_URL:-http://127.0.0.1:4010/v1}}"
CHUNK_CHARS="30000"

while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE_REF="${2:?--base requires a git ref}"; shift 2 ;;
    --no-local-review) DO_LOCAL_REVIEW=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --gateway-url) GATEWAY_URL="${2:?--gateway-url requires a URL}"; shift 2 ;;
    --chunk-chars) CHUNK_CHARS="${2:?--chunk-chars requires an integer}"; shift 2 ;;
    -h|--help) sed -n '2,4p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
if [ "${PREFLIGHT_PR_RUNNING_ROOT:-}" = "$REPO_ROOT" ]; then
  echo "preflight_pr: recursive invocation blocked for $REPO_ROOT" >&2
  exit 2
fi
export PREFLIGHT_PR_RUNNING_ROOT="$REPO_ROOT"

MAIN_ROOT=""
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null || true)"
if [ -n "$COMMON_DIR" ]; then
  MAIN_ROOT="$(cd "$COMMON_DIR/.." 2>/dev/null && pwd || true)"
fi
if [ -n "${PREFLIGHT_PYTHON:-}" ] && [ -x "$PREFLIGHT_PYTHON" ]; then
  PY_BIN="$PREFLIGHT_PYTHON"
elif [ -x "$REPO_ROOT/.venv/bin/python" ]; then
  PY_BIN="$REPO_ROOT/.venv/bin/python"
elif [ -n "$MAIN_ROOT" ] && [ -x "$MAIN_ROOT/.venv/bin/python" ]; then
  PY_BIN="$MAIN_ROOT/.venv/bin/python"
elif [ -x "$HOME/venvs/roxira/bin/python" ]; then
  PY_BIN="$HOME/venvs/roxira/bin/python"
else
  PY_BIN="$(command -v python3)"
fi

MERGE_BASE="$(git merge-base "$BASE_REF" HEAD 2>/dev/null || echo "$BASE_REF")"
CHANGED=()
while IFS= read -r line; do
  [ -n "$line" ] && CHANGED+=("$line")
done < <(
  {
    git diff --name-only "$MERGE_BASE"...HEAD 2>/dev/null || true
    git diff --name-only --cached 2>/dev/null || true
    git diff --name-only 2>/dev/null || true
    git ls-files --others --exclude-standard 2>/dev/null || true
  } | sort -u
)

if [ "${#CHANGED[@]}" -eq 0 ]; then
  echo "preflight_pr: no changed files vs $BASE_REF"
  exit 0
fi

echo "== preflight_pr: ${#CHANGED[@]} changed file(s) vs $BASE_REF"

is_shell_file() {
  local f="$1"
  case "$f" in
    *.sh) return 0 ;;
  esac
  if [ -f "$f" ]; then
    local first
    first="$(head -n 1 "$f" 2>/dev/null || true)"
    case "$first" in
      "#!"*bash*|"#!"*"/sh"*|"#!"*" sh"*) return 0 ;;
    esac
  fi
  return 1
}

SHELL_FILES=()
for f in "${CHANGED[@]}"; do
  [ -f "$f" ] || continue
  if is_shell_file "$f"; then
    SHELL_FILES+=("$f")
  fi
done

if [ "${#SHELL_FILES[@]}" -gt 0 ]; then
  echo "== shell syntax & shellcheck (${#SHELL_FILES[@]} file(s))"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  would run bash -n / shellcheck on: %s\n' "${SHELL_FILES[*]}"
  else
    for sf in "${SHELL_FILES[@]}"; do
      bash -n "$sf"
    done
    if command -v shellcheck >/dev/null 2>&1; then
      shellcheck -S warning "${SHELL_FILES[@]}"
    else
      echo "WARN: shellcheck not installed; ran bash -n only"
    fi
  fi
fi

# Resolve mapped pytest files and shell tests without duplicates
PY_TESTS=()
SH_TESTS=()
map_tests() {
  "$PY_BIN" - "$@" <<'PY_MAP'
import glob, pathlib, sys

root = pathlib.Path.cwd()
changed = sys.argv[1:]
py_tests: set[str] = set()
sh_tests: set[str] = set()

def add_if_exists(path_str: str) -> None:
    p = root / path_str
    if p.is_file():
        if p.suffix == ".py":
            py_tests.add(path_str)
        elif p.suffix == ".sh":
            sh_tests.add(path_str)

def add_glob(pattern: str) -> None:
    for m in sorted(glob.glob(pattern)):
        add_if_exists(m)

for f in changed:
    p = pathlib.Path(f)
    name = p.name
    stem = p.stem
    if name.startswith("test_") and p.suffix == ".py":
        add_if_exists(f)
    if name.startswith("test_") and p.suffix == ".sh":
        add_if_exists(f)
    if f == "scripts/dev/review_desk.py":
        add_if_exists("scripts/dev/tests/test_review_desk.py")
        add_if_exists("scripts/dev/tests/test_dispatch_opencode.py")
    if f == "scripts/dev/dispatch_opencode.sh":
        add_if_exists("scripts/dev/tests/test_dispatch_opencode.py")
    if f.startswith("scripts/dev/"):
        add_if_exists(f"scripts/dev/tests/test_{stem}.py")
        add_if_exists(f"scripts/dev/tests/test_{stem}.sh")
        add_if_exists(f"src/ops/test_{stem}.py")
    if f.startswith("scripts/ops/ci_box/lane_runner/"):
        add_if_exists("src/ops/test_lane_readiness.py")
        add_if_exists("src/ops/test_lane_run_sh.py")
        add_if_exists("scripts/ops/ci_box/lane_runner/test_lane_readiness.py")
        add_if_exists("scripts/ops/ci_box/lane_runner/test_lane_run.sh")
    if f.startswith("scripts/ops/ci_box/merge_gate/") or f.startswith("scripts/ci/merge_gate"):
        add_glob("src/ops/test_merge_gate*.py")
        add_glob("src/ops/test_box_merge_gate*.py")
    if f.startswith("scripts/ops/ci_box/dec16_cutover_"):
        add_glob("scripts/ops/ci_box/test_dec16_cutover_*.py")
    if f.startswith("scripts/infra/gateway_next/"):
        add_if_exists(f"scripts/infra/gateway_next/test_{stem}.py")
        add_glob(f"src/ops/test_*{stem}*.py")
    if f.startswith("src/ops/"):
        add_if_exists(f"src/ops/test_{stem}.py")

for t in sorted(py_tests):
    print(f"PY\t{t}")
for t in sorted(sh_tests):
    print(f"SH\t{t}")
PY_MAP
}

while IFS=$'\t' read -r kind target; do
  [ -n "$kind" ] || continue
  if [ "$kind" = "PY" ]; then
    PY_TESTS+=("$target")
  elif [ "$kind" = "SH" ]; then
    SH_TESTS+=("$target")
  fi
done < <(map_tests "${CHANGED[@]}")

if [ "${#PY_TESTS[@]}" -gt 0 ]; then
  echo "== pytest (${#PY_TESTS[@]} file(s))"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  would run: %s -m pytest -q %s\n' "$PY_BIN" "${PY_TESTS[*]}"
  else
    "$PY_BIN" -m pytest -q "${PY_TESTS[@]}"
  fi
else
  echo "== pytest: no mapped test files"
fi

if [ "${#SH_TESTS[@]}" -gt 0 ]; then
  echo "== shell tests (${#SH_TESTS[@]} file(s))"
  for st in "${SH_TESTS[@]}"; do
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "  would run: bash $st"
    else
      bash "$st"
    fi
  done
fi

echo "== agent guards"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "  would run: $PY_BIN scripts/ci/check_agent_guards.py"
else
  "$PY_BIN" scripts/ci/check_agent_guards.py
fi

if [ "$DO_LOCAL_REVIEW" -eq 1 ]; then
  echo "== local-review (gateway=$GATEWAY_URL, chunk_chars=$CHUNK_CHARS)"
  GATEWAY_NORM="${GATEWAY_URL%/}"
  GW_ROOT="${GATEWAY_NORM%/v1}"
  GW_V1="${GW_ROOT}/v1"
  if ! printf '%s' "$GATEWAY_NORM" | grep -Eq '^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/v1)?$'; then
    echo "SKIP local-review: non-127.0.0.1 gateway URL rejected"
  elif [ "$DRY_RUN" -eq 1 ]; then
    echo "  would probe $GW_ROOT/health and run review_desk.py --diff-file <tmp> --chunk-chars $CHUNK_CHARS --fail-on-blocker"
  elif ! curl -sf --noproxy '*' --max-time 2 "$GW_ROOT/health" >/dev/null 2>&1; then
    echo "SKIP local-review: gateway not reachable at $GW_ROOT/health"
  else
    KEY_VAL="${BIFROST_API_KEY:-${LLM_GATEWAY_KEY:-${LLM_GATEWAY_KEY_BOX_LANES:-}}}"
    if [ -z "$KEY_VAL" ]; then
      KEY_VAL="$("$PY_BIN" - <<'PY_KEY'
import os, pathlib, re, stat

candidates = [
    pathlib.Path.home() / "Secrets/roxira/llm-gateway.env",
    pathlib.Path("scripts/infra/gateway_next/generated/bifrost.env"),
]
for p in candidates:
    try:
        lst = os.lstat(p)
    except OSError:
        continue
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
        continue
    fd = -1
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(p, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
            continue
        if stat.S_IMODE(st.st_mode) != 0o600:
            continue
        with os.fdopen(fd, "r", encoding="utf-8", errors="ignore") as fh:
            fd = -1
            txt = fh.read()
    except OSError:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        continue
    for var in ("BIFROST_API_KEY", "LLM_GATEWAY_KEY_BOX_LANES", "LLM_GATEWAY_KEY"):
        m = re.search(rf'^(?:export\s+)?{var}=["\x27]?([^\s"\x27#]+)["\x27]?', txt, re.M)
        if m:
            print(m.group(1))
            raise SystemExit(0)
PY_KEY
)"
    fi
    if [ -z "$KEY_VAL" ]; then
      echo "SKIP local-review: no gateway key found (env or mode-600 file)"
    else
      TMP_DIFF="$(mktemp "${TMPDIR:-/tmp}/roxira_preflight.XXXXXXXXXX")"
      trap 'rm -f "$TMP_DIFF"' EXIT
      git diff "$MERGE_BASE" > "$TMP_DIFF"
      if [ ! -s "$TMP_DIFF" ]; then
        echo "SKIP local-review: empty diff vs $BASE_REF"
      else
        BIFROST_API_KEY="$KEY_VAL" NO_PROXY="127.0.0.1,localhost" no_proxy="127.0.0.1,localhost" \
          "$PY_BIN" scripts/dev/review_desk.py \
            --diff-file "$TMP_DIFF" \
            --gateway-url "$GW_V1" \
            --chunk-chars "$CHUNK_CHARS" \
            --fail-on-blocker
      fi
    fi
  fi
fi

echo "preflight_pr: PASS"
