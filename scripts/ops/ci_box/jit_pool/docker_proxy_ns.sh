#!/bin/bash
# B1 (#965): netns side of the runner dockerd proxy relay. Run by roxira-docker-proxy-ns.service
# (user runner), installed root-owned by scripts/ops/ci_box/12_root_runner_docker_proxy.sh.
#   docker_proxy_ns.sh <relay-port> <unix-socket>
# Waits for the rootlesskit child, enters its user + network namespace only (no mount namespace,
# so <unix-socket> is the same host path the host-side relay listens on) and forwards
# TCP 127.0.0.1:<relay-port> inside that netns to <unix-socket>. Nothing else crosses.
set -euo pipefail
PORT="${1:?relay port}"
SOCK="${2:?unix socket}"
case "$PORT" in ''|*[!0-9]*) echo "relay port must be a number" >&2; exit 2 ;; esac
PIDFILE="${ROXIRA_CHILD_PID_FILE:-${XDG_RUNTIME_DIR:?}/dockerd-rootless/child_pid}"

for _ in $(seq 1 60); do
  if [ -s "$PIDFILE" ] && [ -d "/proc/$(cat "$PIDFILE")" ] && [ -S "$SOCK" ]; then break; fi
  sleep 1
done
[ -s "$PIDFILE" ] || { echo "rootlesskit child pid file missing: $PIDFILE" >&2; exit 1; }
[ -S "$SOCK" ] || { echo "host relay socket missing: $SOCK" >&2; exit 1; }
CHILD="$(cat "$PIDFILE")"
case "$CHILD" in ''|*[!0-9]*) echo "bad child pid" >&2; exit 1 ;; esac

exec nsenter -U --preserve-credentials -n -t "$CHILD" \
  socat "TCP-LISTEN:$PORT,bind=127.0.0.1,fork,reuseaddr" "UNIX-CONNECT:$SOCK"
