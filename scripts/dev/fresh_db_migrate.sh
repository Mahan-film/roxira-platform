#!/usr/bin/env bash
# Build the enterprise hub database from zero with the TypeORM migrations and check that
# the result is repeatable. Run by scripts/dev/local_ci.sh when migrations change, or directly.
#
#   1. start a throwaway Postgres 17 container (RAM tmpfs, fsync=off, dynamic free port);
#   2. migration:run on the empty database            -> every migration must succeed;
#   3. migration:run again                            -> nothing may be pending;
#   4. forget the baseline row and run it once more on the fully migrated schema
#      (the production situation: the legacy tables already exist) -> schema must be
#      byte-identical before and after, i.e. the baseline is a no-op there;
#   5. single-process revert of every migration, then migration:run again -> must succeed.
#
# Needs docker and enterprise_hub dependencies (auto-hydrated via hydrate_worktree_deps.sh
# when missing). Never touches any other database: only talks to its ephemeral container,
# and always removes it on EXIT/INT/TERM.
#
# Env: FRESH_DB_PORT (default 0 => dynamic OS-assigned port on 127.0.0.1),
#      CI_IMAGE_REGISTRY (default public.ecr.aws/docker/library),
#      FRESH_DB_IMAGE (default ${CI_IMAGE_REGISTRY}/postgres:17),
#      FRESH_DB_SKIP_REVERT=1 to skip step 5,
#      FRESH_DB_REVERT_COUNT=N (optional; defaults to all migrations).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HUB="$ROOT/output_apps/enterprise_hub"
REQUESTED_PORT="${FRESH_DB_PORT:-0}"
CI_IMAGE_REGISTRY="${CI_IMAGE_REGISTRY:-public.ecr.aws/docker/library}"
IMAGE="${FRESH_DB_IMAGE:-${CI_IMAGE_REGISTRY}/postgres:17}"
CTR="rx-fresh-db-$$-$(date +%s)-${RANDOM:-0}"
BASELINE="LegacyBaseline1789000000000"
WORK="$(mktemp -d)"

log() { printf '[fresh-db] %s\n' "$*"; }
die() { printf '[fresh-db] FAIL: %s\n' "$*" >&2; exit 1; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

# Hydrate enterprise_hub dependencies if missing or symlinked
if [ ! -d "$HUB/node_modules" ] || [ -L "$HUB/node_modules" ]; then
  if [ -x "$ROOT/scripts/dev/hydrate_worktree_deps.sh" ]; then
    bash "$ROOT/scripts/dev/hydrate_worktree_deps.sh" "$HUB"
  else
    die "run 'npm ci' in output_apps/enterprise_hub first"
  fi
fi

# Port reservation policy (AGENTS.md §7): when a fixed port is requested, refuse if in use.
port_in_use() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -tln | awk '{print $4}' | grep -Eq "[:.]$1\$"
  else
    local hex; hex="$(printf '%04X' "$1")"
    awk 'NR>1 && $4=="0A" {print $2}' /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -q ":$hex\$"
  fi
}

if [ "$REQUESTED_PORT" != "0" ]; then
  port_in_use "$REQUESTED_PORT" && die "port $REQUESTED_PORT is in use; unset FRESH_DB_PORT for dynamic allocation"
fi

# Throwaway test-only Postgres: RAM tmpfs + non-durable flags + dynamic 127.0.0.1:0:5432 publish.
# Production compose files are never affected.
docker run -d --name "$CTR" \
  -p "127.0.0.1:${REQUESTED_PORT}:5432" \
  --tmpfs /var/lib/postgresql/data:rw,size=512m \
  -e PGDATA=/var/lib/postgresql/data \
  -e POSTGRES_USER=rx -e POSTGRES_PASSWORD=rx -e POSTGRES_DB=rxfresh \
  "$IMAGE" \
  -c fsync=off \
  -c synchronous_commit=off \
  -c full_page_writes=off >/dev/null

PORT="$(docker port "$CTR" 5432/tcp | head -n 1 | awk -F: '{print $NF}')"
[ -n "$PORT" ] || die "could not determine published Postgres port for $CTR"
log "starting $IMAGE on 127.0.0.1:$PORT (container $CTR, tmpfs)"

for _ in $(seq 1 60); do
  docker exec "$CTR" pg_isready -q -h 127.0.0.1 -p 5432 -U rx -d rxfresh 2>/dev/null && break
  sleep 0.5
done
docker exec "$CTR" pg_isready -q -h 127.0.0.1 -p 5432 -U rx -d rxfresh || die "postgres did not become ready"

export DATABASE_HOST=127.0.0.1 DATABASE_PORT="$PORT" DATABASE_USER=rx DATABASE_PASSWORD=rx DATABASE_NAME=rxfresh
psql_q() { docker exec "$CTR" psql -h 127.0.0.1 -p 5432 -U rx -d rxfresh -v ON_ERROR_STOP=1 -Atc "$1"; }
schema_dump() { docker exec "$CTR" pg_dump -h 127.0.0.1 -p 5432 -U rx -d rxfresh --schema-only --no-owner --no-privileges |
  grep -Ev '^\\(un)?restrict '; }  # pg_dump 17.6+ prints a random per-dump token
typeorm() { (cd "$HUB" && TS_NODE_TRANSPILE_ONLY=1 npm run -s "$@") >"$WORK/out.log" 2>&1 || { tail -30 "$WORK/out.log" >&2; return 1; }; }
revert_single_process() {
  local extra_args=()
  if [ -n "${FRESH_DB_REVERT_COUNT:-}" ]; then
    extra_args=(--count "$FRESH_DB_REVERT_COUNT")
  fi
  (
    cd "$HUB" &&
    NODE_PATH="$HUB/node_modules" node \
      -r "$HUB/node_modules/ts-node/register/transpile-only" \
      "$ROOT/scripts/dev/revert_all_migrations.cjs" \
      "$HUB/data-source.ts" \
      "${extra_args[@]}"
  ) >"$WORK/revert.log" 2>&1 || { tail -40 "$WORK/revert.log" >&2; return 1; }
  cat "$WORK/revert.log"
}

[ "$(psql_q "select count(*) from pg_tables where schemaname='public'")" = 0 ] || die "database is not empty"

log "1/4 migration:run on an empty database"
typeorm migration:run || die "migrations failed on an empty database"
ran="$(grep -c 'has been executed successfully' "$WORK/out.log" || true)"
total="$(find "$HUB/migrations" -maxdepth 1 -name '*.ts' | wc -l | tr -d ' ')"
[ "$ran" = "$total" ] || die "ran $ran of $total migrations"
log "    $ran migrations executed"

log "    RLS coverage gate (T192)"
RLS_PSQL="docker exec -i $CTR psql -h 127.0.0.1 -p 5432 -U rx -d rxfresh" bash "$ROOT/scripts/dev/rls_coverage.sh" ||
  die "RLS coverage gate failed (see scripts/dev/rls_coverage.sh)"

log "2/4 migration:run again (must be a no-op)"
typeorm migration:run || die "second migration:run failed"
grep -q 'No migrations are pending' "$WORK/out.log" || die "second run executed something: $(cat "$WORK/out.log")"

log "3/4 baseline on an already migrated schema (production case) must change nothing"
schema_dump >"$WORK/before.sql"
psql_q "delete from migrations where name = '$BASELINE'" >/dev/null
typeorm migration:run || die "baseline failed on a migrated schema"
grep -q "Migration $BASELINE has been executed successfully" "$WORK/out.log" || die "baseline did not run"
schema_dump >"$WORK/after.sql"
diff -u "$WORK/before.sql" "$WORK/after.sql" || die "baseline changed an existing schema"

if [ "${FRESH_DB_SKIP_REVERT:-0}" = 1 ]; then
  log "4/4 revert skipped (FRESH_DB_SKIP_REVERT=1)"
else
  log "4/4 single-process revert all $total, then migration:run again"
  revert_single_process || die "single-process migration revert failed"
  if [ -z "${FRESH_DB_REVERT_COUNT:-}" ]; then
    [ "$(psql_q 'select count(*) from migrations')" = 0 ] || die "migrations table not empty after revert"
  fi
  typeorm migration:run || die "migration:run after a full revert failed"
  ran="$(grep -c 'has been executed successfully' "$WORK/out.log" || true)"
  expected_rerun="${FRESH_DB_REVERT_COUNT:-$total}"
  [ "$ran" = "$expected_rerun" ] || die "re-run after revert executed $ran of $expected_rerun migrations"
fi

log "OK: $(psql_q "select count(*) from pg_tables where schemaname='public'") tables, $total migrations"
