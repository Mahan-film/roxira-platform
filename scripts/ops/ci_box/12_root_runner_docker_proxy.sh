#!/bin/bash
# roxira-ci root setup, part 12 (B1, #965): give the runner's rootless dockerd the local proxy.
#   sudo bash scripts/ops/ci_box/12_root_runner_docker_proxy.sh --check     # read-only: prerequisites + current state
#   sudo bash scripts/ops/ci_box/12_root_runner_docker_proxy.sh --dry-run   # shows what it would do, changes nothing
#   sudo bash scripts/ops/ci_box/12_root_runner_docker_proxy.sh             # apply, restart runner dockerd, pull test
#   sudo bash scripts/ops/ci_box/12_root_runner_docker_proxy.sh --revert    # remove everything this script added
# Idempotent. Prints names, statuses and counts only (no env values, tokens, IPs or log lines).
#
# Why: the runner's rootless dockerd had no proxy, so every image pull went direct, and
# public.ecr.aws (the box CI image registry) is blocked direct from this network. Box CI pulls failed.
# rootlesskit runs dockerd in its own network namespace (slirp4netns with --disable-host-loopback),
# so dockerd cannot reach the host proxy on 127.0.0.1. Enabling host loopback is rejected on purpose:
# CI jobs could then reach every host-loopback service, not only the proxy.
#
# How (a proxy-only relay, nothing else crosses):
#   host side   roxira-docker-proxy-host.service (user runner):
#               socat UNIX-LISTEN:$XDG_RUNTIME_DIR/roxira-docker-proxy.sock (mode 0600) -> TCP 127.0.0.1:<proxy>
#   netns side  roxira-docker-proxy-ns.service (user runner, bound to docker.service):
#               nsenter -U --preserve-credentials -n -t <rootlesskit child>   (no -m: same socket path)
#               socat TCP-LISTEN:127.0.0.1:<relay> -> UNIX-CONNECT:<that socket>
#   dockerd     docker.service.d/roxira-proxy.conf: HTTP(S)_PROXY=http://127.0.0.1:<relay>,
#               NO_PROXY=localhost,127.0.0.1,::1 (every registry goes through the proxy).
# Containers do not inherit the daemon proxy, and the relay listens on the netns loopback only, so
# job containers on the docker bridge cannot use it.
# Does NOT touch: nftables, ufw, xray, sudoers, the system docker daemon, the phone stack, production.
set -euo pipefail

MODE=apply
case "${1:-}" in
  --check) MODE=check ;;
  --dry-run) MODE=dry ;;
  --revert) MODE=revert ;;
  --print-units) MODE=print ;;
  "") ;;
  *) echo "usage: $0 [--check|--dry-run|--revert]" >&2; exit 2 ;;
esac

SRC="$(cd "$(dirname "$0")" && pwd)/jit_pool"
LIB="${ROXIRA_JIT_LIB:-/usr/local/lib/roxira-jit}"
RUNNER="${ROXIRA_RUNNER_USER:-runner}"
PROXY_PORT="${ROXIRA_PROXY_PORT:-10809}"   # local proxy HTTP inbound on the host loopback
RELAY_PORT="${ROXIRA_RELAY_PORT:-13128}"   # inside the rootless netns; below the ephemeral range, off 5432/6379
NO_PROXY_LIST="localhost,127.0.0.1,::1"
# The images box CI pulls (scripts/ci/pick_runner.sh: public.ecr.aws/docker/library on the box).
PULL_TEST="${ROXIRA_PULL_TEST:-public.ecr.aws/docker/library/redis:7.2 public.ecr.aws/docker/library/postgres:17}"
SOCK_NAME=roxira-docker-proxy.sock
HOST_UNIT=roxira-docker-proxy-host.service
NS_UNIT=roxira-docker-proxy-ns.service
DROPIN=roxira-proxy.conf

case "$RELAY_PORT$PROXY_PORT" in *[!0-9]*) echo "ports must be numbers" >&2; exit 2 ;; esac

host_unit() {
  cat <<EOF
[Unit]
Description=Roxira: host side of the runner dockerd proxy relay (B1)
Before=docker.service

[Service]
ExecStart=/usr/bin/socat UNIX-LISTEN:%t/$SOCK_NAME,fork,mode=0600,unlink-early TCP:127.0.0.1:$PROXY_PORT
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
EOF
}

ns_unit() {
  cat <<EOF
[Unit]
Description=Roxira: rootless-netns side of the runner dockerd proxy relay (B1)
After=docker.service $HOST_UNIT
BindsTo=docker.service
PartOf=docker.service
Requires=$HOST_UNIT

[Service]
ExecStart=$LIB/docker_proxy_ns.sh $RELAY_PORT %t/$SOCK_NAME
Restart=always
RestartSec=3
EOF
}

dropin() {
  cat <<EOF
# Roxira B1: rootless dockerd pulls through the local proxy relay (12_root_runner_docker_proxy.sh).
[Unit]
Wants=$HOST_UNIT $NS_UNIT

[Service]
Environment=HTTP_PROXY=http://127.0.0.1:$RELAY_PORT
Environment=HTTPS_PROXY=http://127.0.0.1:$RELAY_PORT
Environment=NO_PROXY=$NO_PROXY_LIST
EOF
}

if [ "$MODE" = print ]; then
  echo "### $HOST_UNIT"; host_unit
  echo "### $NS_UNIT"; ns_unit
  echo "### docker.service.d/$DROPIN"; dropin
  exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo bash $0 ${1:-}"; exit 1
fi

ok()   { echo "OK    $*"; }
todo() { echo "TODO  $*"; }
fail() { echo "FAIL  $*"; exit 1; }
run()  { if [ "$MODE" = dry ]; then echo "[dry-run] $*"; else "$@"; fi; }

id "$RUNNER" >/dev/null 2>&1 || fail "user $RUNNER missing"
RUID="$(id -u "$RUNNER")"
RHOME="$(getent passwd "$RUNNER" | cut -d: -f6)"
RT="/run/user/$RUID"
UDIR="$RHOME/.config/systemd/user"
as_runner() {
  runuser -u "$RUNNER" -- env HOME="$RHOME" XDG_RUNTIME_DIR="$RT" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$RT/bus" DOCKER_HOST="unix://$RT/docker.sock" "$@"
}
busy_jobs() { pgrep -f 'Runner\.Worker' 2>/dev/null | wc -l; }
proxy_log_count() { # proxy_log_count <since>: count only (never lines) of proxy journal lines naming public.ecr.aws
  local n
  n="$(journalctl -q -u xray.service --since "$1" -o cat 2>/dev/null | grep -c 'public\.ecr\.aws' || true)"
  echo "${n:-0}"
}

echo "== prerequisites"
for b in socat nsenter runuser; do
  command -v "$b" >/dev/null 2>&1 && ok "$b present" || fail "$b missing (apt install socat util-linux)"
done
[ -d "$RT" ] && ok "runtime dir of $RUNNER" || fail "$RT missing (is user@$RUID running? loginctl enable-linger $RUNNER)"
as_runner systemctl --user cat docker.service >/dev/null 2>&1 && ok "rootless docker.service (user $RUNNER)" \
  || fail "no rootless docker.service for $RUNNER"
CHILD_PID_FILE="$RT/dockerd-rootless/child_pid"
if [ -s "$CHILD_PID_FILE" ] && [ -d "/proc/$(cat "$CHILD_PID_FILE")" ]; then
  ok "rootlesskit child pid file"
else
  todo "rootlesskit child pid file missing (docker.service not running?)"
fi
if ss -Hltn "sport = :$PROXY_PORT" 2>/dev/null | grep -q '127\.0\.0\.1'; then
  ok "local proxy listens on host loopback:$PROXY_PORT"
else
  fail "nothing listens on host loopback:$PROXY_PORT (proxy down?)"
fi
if [ -s "$CHILD_PID_FILE" ]; then
  CP="$(cat "$CHILD_PID_FILE")"
  if as_runner nsenter -U --preserve-credentials -n -t "$CP" true 2>/dev/null; then
    ok "$RUNNER can enter the rootless netns"
  else
    fail "$RUNNER cannot enter the rootless netns (nsenter -U -n refused)"
  fi
  if as_runner nsenter -U --preserve-credentials -n -t "$CP" ss -Hltn "sport = :$RELAY_PORT" 2>/dev/null | grep -q .; then
    if [ -f "$UDIR/$NS_UNIT" ]; then ok "relay port $RELAY_PORT in netns (ours)"; else fail "relay port $RELAY_PORT already used in the rootless netns"; fi
  else
    ok "relay port $RELAY_PORT free in the rootless netns"
  fi
fi
DROP_STATE="none"
[ -d "$UDIR/docker.service.d" ] && DROP_STATE="$(ls "$UDIR/docker.service.d" | tr '\n' ' ')"
echo "INFO  runner docker.service.d: ${DROP_STATE:-none}"
echo "INFO  running job workers: $(busy_jobs)"

if [ "$MODE" = check ]; then
  echo "== check only, nothing changed"
  exit 0
fi

restart_docker() {
  local n; n="$(busy_jobs)"
  if [ "$n" != 0 ]; then
    fail "$n CI job(s) running on the box; rerun when idle (CI_RUNNER_MODE=hosted keeps new jobs off)"
  fi
  run as_runner systemctl --user daemon-reload
  run as_runner systemctl --user restart docker.service
}

if [ "$MODE" = revert ]; then
  echo "== revert"
  as_runner systemctl --user disable --now "$NS_UNIT" "$HOST_UNIT" 2>/dev/null || true
  rm -f "$UDIR/$NS_UNIT" "$UDIR/$HOST_UNIT" "$UDIR/docker.service.d/$DROPIN"
  rmdir "$UDIR/docker.service.d" 2>/dev/null || true
  rm -f "$LIB/docker_proxy_ns.sh"
  restart_docker
  ok "reverted (runner dockerd has no proxy again)"
  exit 0
fi

[ -f "$SRC/docker_proxy_ns.sh" ] || fail "$SRC/docker_proxy_ns.sh missing (run from a checkout of the repo)"

echo "== 1. netns helper (root-owned, job code cannot change it)"
if cmp -s "$SRC/docker_proxy_ns.sh" "$LIB/docker_proxy_ns.sh" 2>/dev/null; then
  ok "$LIB/docker_proxy_ns.sh"
else
  todo "$LIB/docker_proxy_ns.sh"
  run install -d -o root -g root -m 0755 "$LIB"
  run install -o root -g root -m 0755 "$SRC/docker_proxy_ns.sh" "$LIB/docker_proxy_ns.sh"
fi

echo "== 2. user units and dockerd drop-in (user $RUNNER)"
put() { # put <path> <content-fn>
  local p="$1" fn="$2" tmp
  tmp="$(mktemp)"; "$fn" >"$tmp"
  if cmp -s "$tmp" "$p" 2>/dev/null; then ok "$p"; rm -f "$tmp"; return; fi
  todo "$p"
  if [ "$MODE" = dry ]; then sed 's/^/          /' "$tmp"; rm -f "$tmp"; return; fi
  install -d -o "$RUNNER" -g "$RUNNER" -m 0755 "$(dirname "$p")"
  install -o "$RUNNER" -g "$RUNNER" -m 0644 "$tmp" "$p"; rm -f "$tmp"
}
put "$UDIR/$HOST_UNIT" host_unit
put "$UDIR/$NS_UNIT" ns_unit
put "$UDIR/docker.service.d/$DROPIN" dropin

echo "== 3. enable host relay, restart runner dockerd"
run as_runner systemctl --user daemon-reload
run as_runner systemctl --user enable --now "$HOST_UNIT"
restart_docker
if [ "$MODE" = dry ]; then echo "[dry-run] then: pull test ($PULL_TEST) through the daemon"; exit 0; fi

for _ in $(seq 1 30); do
  as_runner systemctl --user is-active --quiet "$NS_UNIT" && break; sleep 1
done
as_runner systemctl --user is-active --quiet "$HOST_UNIT" && ok "$HOST_UNIT active" || fail "$HOST_UNIT not active"
as_runner systemctl --user is-active --quiet "$NS_UNIT" && ok "$NS_UNIT active" || fail "$NS_UNIT not active"
as_runner docker info --format '{{.HTTPSProxy}}' 2>/dev/null | grep -q ":$RELAY_PORT" \
  && ok "dockerd reports the relay as its HTTPS proxy" || fail "dockerd does not report the relay proxy"

echo "== 4. pull test through the daemon (evidence for #965)"
since="$(date '+%Y-%m-%d %H:%M:%S')"
for img in $PULL_TEST; do
  t0=$(date +%s)
  if as_runner docker pull --quiet "$img" >/dev/null 2>&1; then
    ok "pull $img ($(( $(date +%s) - t0 ))s)"
  else
    fail "pull $img failed"
  fi
done
sleep 1
echo "INFO  proxy journal lines naming public.ecr.aws during the pull test: $(proxy_log_count "$since")"
echo "== done. Revert: sudo bash $0 --revert"
