#!/usr/bin/env bash
# Run locally the same checks .github/workflows/ci.yml runs, so GitHub Actions minutes
# are not needed. Never runs pytest over src/ outside the quarantine in src/ci_quarantine.py
# (src/conftest.py applies it; the pytest command below is exactly what CI runs).
#
# Usage: scripts/dev/local_ci.sh [--base <git-ref>] [--affected]   (default base: origin/main)
# Env:   LOCAL_CI_SKIP_PYTEST=1 to skip the unit-test step.
#        LOCAL_CI_AFFECTED=1 (or --affected) for fast <90s pre-push checks on changed files only.
#        LOCAL_CI_REMOTE=<ssh host> to run on the CI box (scripts/dev/local_ci_remote.sh).
set -euo pipefail

BASE_REF="origin/main"
AFFECTED="${LOCAL_CI_AFFECTED:-0}"
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE_REF="${2:?--base needs a ref}"; shift 2 ;;
    --affected) AFFECTED=1; shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Git hooks run with repo-local vars exported (GIT_DIR, GIT_INDEX_FILE, GIT_PREFIX, ...;
# a push from a worktree sets GIT_DIR=<main>/.git/worktrees/<name>). Tests that build
# throwaway repos would inherit them and run `git init --bare` / `reset --hard` against
# this repo, flipping core.bare=true in the shared .git/config. We are at the top level
# now, so plain repo discovery finds the same repo without them.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

# #947 T227: LOCAL_CI_REMOTE=<ssh host> runs this script on that machine (the CI box) instead,
# streams its output and returns its exit code. Unset (the default) changes nothing.
if [ -n "${LOCAL_CI_REMOTE:-}" ]; then
  exec bash "$REPO_ROOT/scripts/dev/local_ci_remote.sh" "$BASE_REF"
fi

# Self-bootstrap: if ruff or pytest are missing, create a private virtualenv once
# (LOCAL_CI_VENV, default .venv at repo root or ~/venvs/roxira), install the CI tools there and use it.
# Set LOCAL_CI_NO_BOOTSTRAP=1 to disable.
if [ -x "$REPO_ROOT/.venv/bin/python" ]; then
  LOCAL_CI_VENV="$REPO_ROOT/.venv"
else
  LOCAL_CI_VENV="${LOCAL_CI_VENV:-$HOME/venvs/roxira}"
fi
if [ -x "$LOCAL_CI_VENV/bin/python" ]; then
  PATH="$LOCAL_CI_VENV/bin:$PATH"
fi
# A system pytest without the plugins pyproject.toml needs (pytest-timeout, hypothesis) also
# counts as missing: cloud containers ship a bare pytest that rejects --timeout.
if [ "${LOCAL_CI_NO_BOOTSTRAP:-0}" != "1" ] \
  && { ! command -v ruff >/dev/null 2>&1 || ! command -v pytest >/dev/null 2>&1 \
       || ! "$LOCAL_CI_VENV/bin/python" -c 'import pytest_timeout, hypothesis' >/dev/null 2>&1; }; then
  echo "=== bootstrap: installing CI tools into $LOCAL_CI_VENV (first run only) ==="
  if [ -x "$REPO_ROOT/scripts/dev/dev_env.sh" ]; then
    bash "$REPO_ROOT/scripts/dev/dev_env.sh"
  else
    if [ ! -x "$LOCAL_CI_VENV/bin/python" ]; then
      python3 -m venv "$LOCAL_CI_VENV"
    fi
    "$LOCAL_CI_VENV/bin/python" -m pip install --quiet --upgrade pip
    "$LOCAL_CI_VENV/bin/python" -m pip install --quiet 'ruff>=0.16.2,<0.17' \
      -r "$REPO_ROOT/ci/requirements-test.txt"
  fi
  PATH="$LOCAL_CI_VENV/bin:$PATH"
  echo "=== bootstrap done ==="
fi

PASS=()
FAIL=()
SKIP=()

# run_step <name> <command...>: record PASS/FAIL, never abort the run.
run_step() {
  local name="$1"
  shift
  echo
  echo "=== $name ==="
  if "$@"; then
    PASS+=("$name")
  else
    FAIL+=("$name")
  fi
}

skip_step() {
  echo
  echo "=== $1 === SKIPPED: $2"
  SKIP+=("$1 ($2)")
}

have() { command -v "$1" >/dev/null 2>&1; }

changed_files() {
  if git rev-parse --verify --quiet "$BASE_REF" >/dev/null; then
    git diff --name-only "$BASE_REF"...HEAD
    git diff --name-only HEAD
  else
    echo "warning: base ref $BASE_REF not found; treating everything as changed" >&2
    git ls-files
  fi
}
CHANGED="$(changed_files | sort -u)"
changed_matches() { printf '%s\n' "$CHANGED" | grep -Eq "$1"; }

# ruff: CI reports but does not block (thousands of pre-existing violations).
step_ruff() {
  ruff check . --statistics | head -25 || true
  return 0
}

# undefined names: blocking.
step_undefined_names() {
  ruff check --select F821,F822,F823 \
    output_apps/generated_modules/smartjudge output_apps/ecosystem_core/src src \
    --exclude output_apps/ecosystem_core/src/crawlers/roxira_factory_core.py \
    --exclude src/legal_intelligence/inject_remaining_corpus.py
}

# system inventory: blocking. --check does not modify the tree. If it fails, run
# `python3 scripts/gen_system_inventory.py` and commit the generated file.
step_inventory() {
  python3 scripts/gen_system_inventory.py --check
}

# pytest: blocking; the quarantine list is applied by src/conftest.py.
step_pytest() {
  if ! grep -q 'ci_quarantine' src/conftest.py; then
    echo "src/conftest.py no longer applies src/ci_quarantine.py; refusing to run pytest." >&2
    return 1
  fi
  pytest -m "not integration" -q --timeout=60
}

# gitleaks: scan only commits this branch adds (history contains secrets on purpose).
step_gitleaks() {
  local range
  if git rev-parse --verify --quiet "$BASE_REF" >/dev/null; then
    range="$BASE_REF..HEAD"
  else
    range="-1 HEAD"
  fi
  echo "Scanning $range"
  gitleaks git --config .gitleaks.toml --log-opts="$range" --redact --no-banner --verbose .
}

# provider keys: gitleaks' generic rules miss provider-specific formats, so also grep every
# tracked file for them. Prints file names and counts only, never the matching line.
step_provider_keys() {
  local pat hits
  pat='(tvly-(dev|prod)-[A-Za-z0-9]{16,}|BSA[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}|sk-or-v1-[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|jina_[A-Za-z0-9]{20,}|fc-[a-f0-9]{24,})'
  hits="$(git grep -cEI "$pat" -- . ':(exclude)*.lock' || true)"
  if [ -n "$hits" ]; then
    echo "Provider-style API keys found in tracked files (file:count). Remove them and rotate the keys:"
    echo "$hits"
    return 1
  fi
  echo "no provider-style API keys in tracked files"
}

LOCAL_CI_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Helper: hydrate node_modules from lockfile-hashed golden cache (fixes Turbopack symlink errors).
hydrate_deps() {
  local app_dir="$1"
  if [ -x "$LOCAL_CI_ROOT/scripts/dev/hydrate_worktree_deps.sh" ]; then
    bash "$LOCAL_CI_ROOT/scripts/dev/hydrate_worktree_deps.sh" "$app_dir"
  elif [ ! -d "$app_dir/node_modules" ]; then
    (cd "$app_dir" && npm ci --no-audit --no-fund)
  fi
}

# Helper: run non-blocking oxlint and print only its concise summary lines.
run_oxlint_summary() {
  local out
  if out="$(npm run -s lint:oxlint 2>&1)"; then
    printf '%s\n' "$out" | tail -n 3
  else
    printf '%s\n' "$out" | grep -E '^(Found |Finished in )' || printf '%s\n' "$out" | tail -n 5
    echo "oxlint reported findings (non-blocking, as in CI)"
  fi
}

# frontend: eslint --quiet (errors block, warnings muted); oxlint/TS7 summarized; build blocking.
step_frontend() {
  (
    hydrate_deps "$LOCAL_CI_ROOT/output_apps/enterprise_hub/frontend"
    cd output_apps/enterprise_hub/frontend
    if [ "$AFFECTED" = "1" ] && ! changed_matches '^output_apps/enterprise_hub/frontend/(package(-lock)?\.json|next\.config\.)'; then
      mapfile -t fe_files < <(printf '%s\n' "$CHANGED" | sed -n 's|^output_apps/enterprise_hub/frontend/||p' | grep -E '\.(ts|tsx)$' || true)
      if [ "${#fe_files[@]}" -gt 0 ]; then
        npx eslint --quiet "${fe_files[@]}"
      fi
      npx tsc --noEmit
      return 0
    fi
    run_oxlint_summary
    npm run lint -- --quiet
    ts7_out="$(npm run -s typecheck:ts7 2>&1)" || {
      ts7_cnt="$(printf '%s\n' "$ts7_out" | grep -c 'error TS' || true)"
      echo "TypeScript 7 type-check reported ${ts7_cnt} error(s) (report-only, as in CI)"
    }
    NEXT_TELEMETRY_DISABLED=1 npm run build
  )
}

if have ruff; then
  if [ "$AFFECTED" != "1" ]; then
    run_step "ruff (report-only)" step_ruff
  else
    skip_step "ruff (report-only)" "skipped in --affected mode"
  fi
  run_step "undefined names" step_undefined_names
else
  skip_step "ruff" "not installed: pip install 'ruff>=0.16.2,<0.17'"
  FAIL+=("undefined names (ruff missing)")
fi

run_step "system inventory up to date" step_inventory
run_step "no new hardcoded model ids" python3 scripts/ci/check_hardcoded_model_ids.py
run_step "pinned GitHub Actions" python3 scripts/ci/check_pinned_actions.py
# T207: money/tenant/model/secret guards, blocking, only on lines added since the base.
run_step "agent guards (added lines)" python3 scripts/ci/check_agent_guards.py --base "$BASE_REF"

# T337: frontend route & orphan-page audit (report-only, issue #1286)
step_route_audit() {
  python3 scripts/ci/audit_frontend_routes.py --report-only
}
if [ "$AFFECTED" != "1" ]; then
  run_step "frontend route & orphan-page audit (report-only)" step_route_audit
else
  skip_step "frontend route & orphan-page audit (report-only)" "skipped in --affected mode"
fi

# reviewer family: REPORT-ONLY for now (prints the finding, never fails the run).
step_reviewer_family() {
  python3 scripts/dev/check_reviewer_family.py || echo "report-only: fix config/models.yaml reviewer/executor families"
  return 0
}
run_step "reviewer family differs from executor" step_reviewer_family

if [ "${LOCAL_CI_SKIP_PYTEST:-0}" = "1" ]; then
  skip_step "pytest (unit)" "LOCAL_CI_SKIP_PYTEST=1"
elif have pytest; then
  run_step "pytest (unit, quarantined)" step_pytest
else
  skip_step "pytest (unit)" "not installed: pip install -r ci/requirements-test.txt"
  FAIL+=("pytest (missing)")
fi

run_step "provider API keys in tracked files" step_provider_keys

# Pinned, SHA-256-verified binary (scripts/dev/install_gitleaks.sh) so local and CI scan the same way.
if GL_BIN="$(bash scripts/dev/install_gitleaks.sh 2>/dev/null)"; then
  gitleaks() { "$GL_BIN" "$@"; }
  run_step "gitleaks (new commits)" step_gitleaks
elif have gitleaks; then
  run_step "gitleaks (new commits, unpinned local binary)" step_gitleaks
else
  skip_step "gitleaks" "not installed and the pinned download failed"
fi

if changed_matches '^output_apps/enterprise_hub/frontend/'; then
  if have npm; then
    run_step "frontend lint + build" step_frontend
  else
    skip_step "frontend" "npm not installed"
    FAIL+=("frontend (npm missing)")
  fi
else
  skip_step "frontend" "no changes under output_apps/enterprise_hub/frontend"
fi

# backend (T202): oxlint first (non-blocking, as in CI), tsc 5.9 blocking, TypeScript 7 report-only.
# Jest and the Postgres specs stay in CI.
step_backend() {
  (
    hydrate_deps "$LOCAL_CI_ROOT/output_apps/enterprise_hub"
    cd output_apps/enterprise_hub
    if [ "$AFFECTED" = "1" ]; then
      npx tsc --noEmit
      mapfile -t be_files < <(printf '%s\n' "$CHANGED" | sed -n 's|^output_apps/enterprise_hub/||p' | grep -v '^frontend/' | grep -E '\.ts$' || true)
      if [ "${#be_files[@]}" -gt 0 ]; then
        npx jest --findRelatedTests "${be_files[@]}" --passWithNoTests --runInBand
      fi
      return 0
    fi
    run_oxlint_summary
    npx tsc --noEmit
    npm run typecheck:ts7 || echo "TypeScript 7 type-check reported errors (report-only, as in CI)"
  )
}

if printf '%s\n' "$CHANGED" | grep -Ev '^output_apps/enterprise_hub/frontend/' | grep -Eq '^output_apps/enterprise_hub/'; then
  if have npm; then
    run_step "backend oxlint + tsc + TS7" step_backend
  else
    skip_step "backend" "npm not installed"
    FAIL+=("backend (npm missing)")
  fi
else
  skip_step "backend" "no changes under output_apps/enterprise_hub (outside frontend)"
fi

# migration lint (T170): ids above origin/main's newest and unique (blocking), then Squawk on the
# added migrations (blocking: not-null and prefer-robust-stmts; the rest report-only).
step_migration_ids() {
  python3 scripts/dev/check_migration_ids.py --base "$BASE_REF"
}
step_migration_squawk() {
  # SHA-256-verified official release binary (pinned in install_squawk.sh) unless $SQUAWK is set.
  if [ -z "${SQUAWK:-}" ]; then
    SQUAWK="$(bash scripts/dev/install_squawk.sh)" || return 1
    export SQUAWK
  fi
  python3 scripts/dev/lint_migrations_squawk.py --base "$BASE_REF"
}
if changed_matches '^output_apps/enterprise_hub/migrations/|^scripts/dev/(check_migration_ids|lint_migrations_squawk)\.py|^scripts/dev/install_squawk\.sh$'; then
  run_step "migration ids above origin/main" step_migration_ids
  run_step "Squawk on new migrations" step_migration_squawk
else
  skip_step "migration lint" "no changes under enterprise_hub/migrations"
fi

# fresh DB migrations: build the hub DB from zero on a throwaway Postgres 17 container
# (scripts/dev/fresh_db_migrate.sh). Only when migrations or the data source changed.
step_fresh_db() {
  hydrate_deps "$LOCAL_CI_ROOT/output_apps/enterprise_hub" || return 1
  bash scripts/dev/fresh_db_migrate.sh
}

if changed_matches '^output_apps/enterprise_hub/(migrations/|data-source\.ts$)|^scripts/dev/(fresh_db_migrate|rls_coverage)\.sh$|^scripts/dev/revert_all_migrations\.cjs$|^scripts/dev/rls_allowlist\.txt$'; then
  if ! have docker || ! docker info >/dev/null 2>&1; then
    skip_step "fresh DB migrations" "docker not available (start docker, then run scripts/dev/fresh_db_migrate.sh)"
  elif ! have npm; then
    skip_step "fresh DB migrations" "npm not installed"
  else
    run_step "fresh DB migrations" step_fresh_db
  fi
else
  skip_step "fresh DB migrations" "no changes under enterprise_hub/migrations or data-source.ts"
fi

echo
echo "================ LOCAL CI SUMMARY ================"
for s in "${PASS[@]+"${PASS[@]}"}"; do echo "PASS  $s"; done
for s in "${SKIP[@]+"${SKIP[@]}"}"; do echo "SKIP  $s"; done
for s in "${FAIL[@]+"${FAIL[@]}"}"; do echo "FAIL  $s"; done
echo "=================================================="
if [ "${#FAIL[@]}" -gt 0 ]; then
  echo "RESULT: FAIL (${#FAIL[@]} failing)"
  exit 1
fi
echo "RESULT: PASS"
