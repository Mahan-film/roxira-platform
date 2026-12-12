#!/usr/bin/env bash
# Offline-mockable readiness verifier for the roxira-ci local_host cutover kit.
set -euo pipefail

PG_HOST="${ROXIRA_LOCAL_PG_HOST:-127.0.0.1}"
PG_PORT="${ROXIRA_LOCAL_PGB_PORT:-6432}"
PG_DB="${ROXIRA_LOCAL_PGB_DB:-roxira_rls}"
PG_USER="${ROXIRA_LOCAL_APP_USER:-roxira_app}"
VALKEY_HOST="${ROXIRA_LOCAL_VALKEY_HOST:-127.0.0.1}"
VALKEY_PORT="${ROXIRA_LOCAL_VALKEY_PORT:-6379}"
QDRANT_URL="${ROXIRA_LOCAL_QDRANT_URL:-http://127.0.0.1:6333}"
QDRANT_PATH="${ROXIRA_LOCAL_QDRANT_PATH:-/srv/data/qdrant}"
RESTIC_ROOT="${ROXIRA_LOCAL_RESTIC_ROOT:-/srv/data}"
CFD_READY_URL="${ROXIRA_LOCAL_CLOUDFLARED_READY_URL:-http://127.0.0.1:2000/ready}"

pg_ver="$(psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -qtAX -c "SELECT current_setting('server_version_num')::int")"
role_flags="$(psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -qtAX -c "SELECT current_user || '|' || rolsuper || '|' || rolbypassrls FROM pg_roles WHERE rolname = current_user")"
maintain_cnt="$(psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -qtAX -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') AND has_table_privilege('roxira_app', c.oid, 'MAINTAIN')")"
valkey_pong="$(valkey-cli -h "$VALKEY_HOST" -p "$VALKEY_PORT" ping)"
qdrant_http="$(curl -s -o /dev/null -w '%{http_code}' "${QDRANT_URL}/readyz")"
restic snapshots --repo "${RESTIC_ROOT}/restic" >/dev/null
cfd_http="$(curl -s -o /dev/null -w '%{http_code}' "$CFD_READY_URL")"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 - "$SCRIPT_DIR" "$pg_ver" "$role_flags" "$maintain_cnt" "$PG_DB" "$valkey_pong" "$QDRANT_PATH" "$qdrant_http" "$RESTIC_ROOT" "$cfd_http" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from cutover_contract import CutoverProbeInput, validate_cutover_probe

pg_ver, role_flags, maintain_cnt, pg_db, valkey_pong, q_path, q_http, r_root, cfd_http = sys.argv[2:11]
user, rolsuper, rolbypass = role_flags.strip().split("|")
probe = CutoverProbeInput(
    pg_version_num=int(pg_ver),
    app_role=user,
    rolsuper=(rolsuper == "t"),
    rolbypassrls=(rolbypass == "t"),
    maintain_count=int(maintain_cnt),
    pgbouncer_alias=pg_db,
    server_reset_query_always=1,
    valkey_pong=valkey_pong,
    qdrant_path=q_path,
    qdrant_ready_http=int(q_http),
    restic_root=r_root,
    cloudflared_ready_http=int(cfd_http),
)
errs = validate_cutover_probe(probe)
if errs:
    for e in errs:
        print(f"FAIL: {e}", file=sys.stderr)
    sys.exit(1)
print("CUTOVER_CONTRACT_OK")
PY
