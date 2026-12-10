#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHARE_DIR="${HOME}/.local/share/roxira-box-daily"
UNIT_DIR="${HOME}/.config/systemd/user"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] install -m 0755 ${SCRIPT_DIR}/box_daily.py ${SHARE_DIR}/box_daily.py"
  echo "[dry-run] install -m 0644 ${SCRIPT_DIR}/roxira-box-daily.{service,timer} ${UNIT_DIR}/"
  echo "[dry-run] systemctl --user daemon-reload && systemctl --user enable --now roxira-box-daily.timer"
  exit 0
fi

mkdir -p "${SHARE_DIR}" "${UNIT_DIR}"
install -m 0755 "${SCRIPT_DIR}/box_daily.py" "${SHARE_DIR}/box_daily.py"
install -m 0644 "${SCRIPT_DIR}/roxira-box-daily.service" "${UNIT_DIR}/roxira-box-daily.service"
install -m 0644 "${SCRIPT_DIR}/roxira-box-daily.timer" "${UNIT_DIR}/roxira-box-daily.timer"

systemctl --user daemon-reload
systemctl --user enable --now roxira-box-daily.timer
