#!/usr/bin/env bash
# Install the one-line box health reporter for the CURRENT user (mahanfilms on the box). No sudo.
#   bash install_user.sh            # dry-run (default): prints plan, changes nothing
#   bash install_user.sh --apply    # install script + enable 10-min user timer
#   bash install_user.sh --apply --no-enable
# Undo:
#   systemctl --user disable --now roxira-box-health.timer
#   rm -f ~/.config/systemd/user/roxira-box-health.{service,timer}
#   systemctl --user daemon-reload
#   rm -rf ~/.local/share/roxira-box-health
set -euo pipefail

APPLY=0 ENABLE=1
for a in "$@"; do
  case "$a" in
    --apply) APPLY=1 ;;
    --dry-run) APPLY=0 ;;
    --no-enable) ENABLE=0 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

SRC="$(cd "$(dirname "$0")" && pwd)"
SHARE="$HOME/.local/share/roxira-box-health"
BIN="$SHARE/bin"
UNITS="$HOME/.config/systemd/user"

say() { if [ "$APPLY" = 1 ]; then echo "+ $*"; else echo "[dry-run] would: $*"; fi; }
do_() { if [ "$APPLY" = 1 ]; then "$@"; fi; }

[ "$(id -u)" -ne 0 ] || { echo "run as the box user, not root" >&2; exit 1; }
[ "$APPLY" = 1 ] || echo "DRY-RUN: nothing is changed. Add --apply to install."

for d in "$BIN" "$UNITS"; do
  [ -d "$d" ] || { say "mkdir -p $d"; do_ mkdir -p "$d"; }
done

put() {
  if [ -f "$3" ] && cmp -s "$2" "$3"; then echo "= unchanged $3"; return; fi
  say "install -m $1 $2 -> $3"; do_ install -m "$1" "$2" "$3"
}

put 0755 "$SRC/box_health.py" "$BIN/box_health.py"
put 0644 "$SRC/roxira-box-health.service" "$UNITS/roxira-box-health.service"
put 0644 "$SRC/roxira-box-health.timer" "$UNITS/roxira-box-health.timer"

if [ "$ENABLE" = 1 ]; then
  say "systemctl --user daemon-reload"; do_ systemctl --user daemon-reload
  say "systemctl --user enable --now roxira-box-health.timer"
  do_ systemctl --user enable --now roxira-box-health.timer
  say "systemctl --user start roxira-box-health.service"
  do_ systemctl --user start roxira-box-health.service || echo "! first run failed; check journalctl --user -u roxira-box-health"
fi
