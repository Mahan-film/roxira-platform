#!/usr/bin/env bash
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
unit_dir="$HOME/.config/systemd/user"
mkdir -p "$unit_dir" "$HOME/.cache/roxira"
install -m 0644 "$src/roxira-hub-autopilot.service" "$src/roxira-hub-autopilot.timer" "$unit_dir/"
systemctl --user daemon-reload
systemctl --user enable --now roxira-hub-autopilot.timer
echo "installed roxira-hub-autopilot.timer (5m)"
echo "logs: journalctl --user -u roxira-hub-autopilot -f"
echo "stop: touch ~/.cache/roxira/hub_autopilot.KILL"
