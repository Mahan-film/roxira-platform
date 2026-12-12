#!/bin/bash
# roxira-ci root setup, part 14: Ubuntu 26.04 24/7 headless lid/UPower guard + registry:3.1.2 pull-through cache.
#   sudo bash scripts/ops/ci_box/14_root_headless_upower_cache.sh --dry-run
#   sudo bash scripts/ops/ci_box/14_root_headless_upower_cache.sh --apply
#   sudo bash scripts/ops/ci_box/14_root_headless_upower_cache.sh --revert
#   bash scripts/ops/ci_box/14_root_headless_upower_cache.sh --print
set -euo pipefail

MODE=apply
LOGIND_DIR="${ROXIRA_LOGIND_DIR:-/etc/systemd/logind.conf.d}"
UPOWER_DIR="${ROXIRA_UPOWER_DIR:-/etc/UPower/UPower.conf.d}"
SYSTEMD_DIR="${ROXIRA_SYSTEMD_DIR:-/etc/systemd/system}"
REG_CFG_DIR="${ROXIRA_REGISTRY_CONFIG_DIR:-/etc/roxira/registry-cache}"
REG_DATA_DIR="${ROXIRA_REGISTRY_DATA_DIR:-/srv/data/docker-registry-cache}"
DOCKER_DAEMON_JSON="${ROXIRA_DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"
REGISTRY_IMAGE="${ROXIRA_REGISTRY_IMAGE:-registry:3.1.2}"
REGISTRY_PORT="${ROXIRA_REGISTRY_PORT:-5000}"

LOGIND_FILE="$LOGIND_DIR/99-headless.conf"
UPOWER_FILE="$UPOWER_DIR/99-roxira-headless.conf"
REG_CFG_FILE="$REG_CFG_DIR/config.yml"
REG_UNIT_FILE="$SYSTEMD_DIR/roxira-registry-cache.service"

render_logind_conf() {
  cat <<'EOF'
# Roxira 24/7 headless lid/idle guard (14_root_headless_upower_cache.sh)
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
}

render_upower_conf() {
  cat <<'EOF'
# Roxira UPower headless guard (14_root_headless_upower_cache.sh)
[UPower]
IgnoreLid=true
UsePercentageForPolicy=false
EOF
}

render_registry_config() {
  cat <<'EOF'
version: 0.1
log:
  fields:
    service: registry
storage:
  filesystem:
    rootdirectory: /var/lib/registry
http:
  addr: 0.0.0.0:5000
proxy:
  remoteurl: https://registry-1.docker.io
EOF
}

render_registry_unit() {
  cat <<EOF
# Roxira Docker pull-through cache (14_root_headless_upower_cache.sh)
[Unit]
Description=Roxira local Docker pull-through cache ($REGISTRY_IMAGE)
After=docker.service network-online.target
Requires=docker.service

[Service]
Restart=always
RestartSec=5
ExecStartPre=-/usr/bin/docker rm -f roxira-registry-cache
ExecStart=/usr/bin/docker run --rm --name roxira-registry-cache -p 127.0.0.1:${REGISTRY_PORT}:5000 -v ${REG_DATA_DIR}:/var/lib/registry -v ${REG_CFG_FILE}:/etc/distribution/config.yml:ro ${REGISTRY_IMAGE}
ExecStop=/usr/bin/docker stop roxira-registry-cache

[Install]
WantedBy=multi-user.target
EOF
}

merge_daemon_json() {
  local target="$1"
  local mirror_url="http://127.0.0.1:${REGISTRY_PORT}"
  python3 - "$target" "$mirror_url" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
mirror = sys.argv[2]
data = {}
if path.exists():
    raw = path.read_text(encoding="utf-8").strip()
    if raw:
        data = json.loads(raw)
mirrors = list(data.get("registry-mirrors", []))
if mirror not in mirrors:
    mirrors.insert(0, mirror)
data["registry-mirrors"] = mirrors
path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY
}

main() {
  case "${1:-}" in
    --dry-run) MODE=dry ;;
    --apply|"") MODE=apply ;;
    --revert) MODE=revert ;;
    --print) MODE=print ;;
    *) echo "usage: $0 [--print|--dry-run|--apply|--revert]" >&2; exit 2 ;;
  esac

  if [ "$MODE" = print ]; then
    echo "### $LOGIND_FILE"
    render_logind_conf
    echo "### $UPOWER_FILE"
    render_upower_conf
    echo "### $REG_CFG_FILE"
    render_registry_config
    echo "### $REG_UNIT_FILE"
    render_registry_unit
    return 0
  fi

  if [ "$MODE" = dry ]; then
    echo "[dry-run] install $LOGIND_FILE"
    echo "[dry-run] install $UPOWER_FILE"
    echo "[dry-run] mask sleep.target suspend.target hibernate.target hybrid-sleep.target"
    echo "[dry-run] install $REG_CFG_FILE and $REG_UNIT_FILE ($REGISTRY_IMAGE)"
    echo "[dry-run] ensure registry mirror http://127.0.0.1:${REGISTRY_PORT} in $DOCKER_DAEMON_JSON"
    return 0
  fi

  [ "$(id -u)" -eq 0 ] || { echo "run as root: sudo bash $0 ${1:-}" >&2; exit 1; }

  if [ "$MODE" = revert ]; then
    systemctl disable --now roxira-registry-cache.service >/dev/null 2>&1 || true
    rm -f "$LOGIND_FILE" "$UPOWER_FILE" "$REG_CFG_FILE" "$REG_UNIT_FILE"
    systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 || true
    systemctl daemon-reload
    echo "reverted headless/UPower/registry-cache drop-ins"
    return 0
  fi

  install -d -m 0755 "$LOGIND_DIR" "$UPOWER_DIR" "$REG_CFG_DIR" "$REG_DATA_DIR" "$SYSTEMD_DIR"
  render_logind_conf > "$LOGIND_FILE" && chmod 0644 "$LOGIND_FILE"
  render_upower_conf > "$UPOWER_FILE" && chmod 0644 "$UPOWER_FILE"
  render_registry_config > "$REG_CFG_FILE" && chmod 0644 "$REG_CFG_FILE"
  render_registry_unit > "$REG_UNIT_FILE" && chmod 0644 "$REG_UNIT_FILE"
  merge_daemon_json "$DOCKER_DAEMON_JSON"

  systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 || true
  systemctl daemon-reload
  systemctl restart systemd-logind >/dev/null 2>&1 || true
  systemctl restart upower >/dev/null 2>&1 || true
  systemctl enable --now roxira-registry-cache.service >/dev/null 2>&1 || true
  echo "applied headless/UPower/registry-cache configuration"
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
