#!/bin/bash
# roxira-ci root setup, part 13 (B8, #965): CPU/memory priorities so the phone stack is never starved.
#   sudo bash scripts/ops/ci_box/13_root_resource_limits.sh --dry-run   # shows what it would do, changes nothing
#   sudo bash scripts/ops/ci_box/13_root_resource_limits.sh             # apply (no restarts)
#   sudo bash scripts/ops/ci_box/13_root_resource_limits.sh --revert    # remove only the files this script wrote
# Idempotent. Each setting is its own drop-in file 60-roxira-b8.conf, so --revert never touches other drop-ins
# (systemctl revert would also delete the phone units' OnFailure drop-ins). Values apply at once through
# `systemctl set-property --runtime` and persist through the drop-in files; nothing is restarted.
#
# What (the phone stack first, R20 / D6 until it moves off this laptop):
#   system.slice            CPUWeight=400 MemoryLow=2G   phone containers (system docker), voice-ai-*, the proxy:
#                                                       4x the CPU share of all users together under load, and
#                                                       2 GB protected from reclaim.
#   voice-ai-agent/-tts     CPUWeight=1000               first inside system.slice.
#   user-1002.slice         CPUWeight=50 MemoryHigh=6G MemoryMax=8G
#                           (mahanfilms: builder lanes, bridge, merge gate, hub pushes with local CI).
# Already capped and not changed here: user@runner (08_root_ci_pool.sh: CPUQuota 600%, MemoryHigh 12G).
# Does NOT touch: nftables, ufw, xray, sudoers, the phone stack config, production.
set -euo pipefail

MODE=apply
case "${1:-}" in
  --dry-run) MODE=dry ;;
  --revert) MODE=revert ;;
  --print) MODE=print ;;
  "") ;;
  *) echo "usage: $0 [--dry-run|--revert]" >&2; exit 2 ;;
esac
ETC="${ROXIRA_SYSTEMD_ETC:-/etc/systemd/system}"
LANE_USER="${ROXIRA_LANE_USER:-mahanfilms}"
NAME=60-roxira-b8.conf

# unit|section|properties (space separated)
settings() {
  local luid
  luid="$(id -u "$LANE_USER" 2>/dev/null || echo 1002)"
  cat <<EOF
system.slice|Slice|CPUWeight=400 MemoryLow=2G
voice-ai-agent.service|Service|CPUWeight=1000
voice-ai-tts.service|Service|CPUWeight=1000
user-$luid.slice|Slice|CPUWeight=50 MemoryHigh=6G MemoryMax=8G
EOF
}

render() { # render <section> <props...>
  local sec="$1"; shift
  printf '# Roxira B8 (13_root_resource_limits.sh). Remove with --revert.\n[%s]\n' "$sec"
  for p in "$@"; do printf '%s\n' "$p"; done
}

if [ "$MODE" = print ]; then
  settings | while IFS='|' read -r unit sec props; do
    echo "### $unit"; # shellcheck disable=SC2086
    render "$sec" $props
  done
  exit 0
fi

[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo bash $0 ${1:-}"; exit 1; }
ok()   { echo "OK    $*"; }
todo() { echo "TODO  $*"; }

if [ "$MODE" = revert ]; then
  settings | while IFS='|' read -r unit _ _; do
    f="$ETC/$unit.d/$NAME"
    if [ -f "$f" ]; then rm -f "$f"; rmdir "$ETC/$unit.d" 2>/dev/null || true; ok "removed $f"; fi
  done
  systemctl daemon-reload
  echo "reverted. Runtime values stay until the next reboot or: systemctl set-property --runtime <unit> CPUWeight= MemoryLow= MemoryHigh= MemoryMax="
  exit 0
fi

settings | while IFS='|' read -r unit sec props; do
  if ! systemctl cat "$unit" >/dev/null 2>&1 && [ "${unit%.slice}" = "$unit" ]; then
    echo "SKIP  $unit (no such unit)"; continue
  fi
  f="$ETC/$unit.d/$NAME"
  tmp="$(mktemp)"
  # shellcheck disable=SC2086
  render "$sec" $props > "$tmp"
  if cmp -s "$tmp" "$f" 2>/dev/null; then
    ok "$f"
  else
    todo "$f: $props"
    if [ "$MODE" = dry ]; then
      echo "[dry-run] install $f; systemctl set-property --runtime $unit $props"
    else
      install -d -m 0755 "$ETC/$unit.d"
      install -m 0644 "$tmp" "$f"
      # shellcheck disable=SC2086
      systemctl set-property --runtime "$unit" $props || echo "NOTE  $unit: runtime set failed, the drop-in applies at its next start"
    fi
  fi
  rm -f "$tmp"
done
[ "$MODE" = dry ] && { echo "dry-run complete, nothing changed."; exit 0; }
systemctl daemon-reload
echo "== effective values"
settings | while IFS='|' read -r unit _ props; do
  keys=""; for p in $props; do keys="$keys -p ${p%%=*}"; done
  # shellcheck disable=SC2086
  echo "$unit: $(systemctl show "$unit" $keys 2>/dev/null | tr '\n' ' ')"
done
echo "== done. Revert: sudo bash $0 --revert"
