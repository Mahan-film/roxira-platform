#!/bin/bash
# Proxy v2 for roxira-ci (2026-11-29): sing-box urltest [current upstream, hysteria2] in place of the
# single-upstream Xray client, same local ports (HTTP 10809, SOCKS 10808), same user (xray, which the
# egress lock already lets out). Owner runs ONE step at a time:
#   sudo bash install_proxy_v2.sh describe                 # read-only: current Xray shape, units, ports
#   sudo DIRECT_SUFFIXES=<sfx> DIRECT_TEST_URL=<url> bash install_proxy_v2.sh prepare
#                                                          # install the verified sing-box binary, then
#                                                          # "paste now": the Hysteria2 JSON (hidden input)
#   sudo bash install_proxy_v2.sh test                     # build test config, start test unit on 10819/10818, verify
#   sudo bash install_proxy_v2.sh switch                   # final config on 10809/10808, stop+disable xray
#                                                          # (NOT deleted), verify, automatic rollback on failure
#   sudo bash install_proxy_v2.sh verify [http-port]       # tests only
#   sudo bash install_proxy_v2.sh status                   # which outbound is active (tags only)
#   sudo bash install_proxy_v2.sh rollback                 # sing-box off, xray back on
# Every changing step accepts --dry-run as the second argument. Prints codes, timings, tags and
# structure only: never an address, password, UUID or key. Deletes nothing.
# Does NOT touch: nftables, ufw, sudoers, /etc/xray (read only), production.
set -euo pipefail
CMD="${1:-}"; DRY=0
[ "${2:-}" = "--dry-run" ] && DRY=1
HERE="$(cd "$(dirname "$0")" && pwd)"
GEN="$HERE/singbox_config.py"
VER=1.14.6
SHA=273e16c1c7881bee94d71e2e38f5bbb5e14971995fd8dd4e145394bf6d23311b   # GitHub release asset digest
URL="https://github.com/SagerNet/sing-box/releases/download/v$VER/sing-box-$VER-linux-amd64.tar.gz"
BIN=/usr/local/bin/sing-box
ETC=/etc/roxira-proxy
XRAY_CFG=/etc/xray/config.json
PROXY_USER=xray
CUR_PROXY="http://127.0.0.1:10809"   # used only to download the binary through the current proxy

say()  { echo "$*"; }
ok()   { echo "OK    $*"; }
fail() { echo "FAIL  $*"; exit 1; }
run()  { if [ "$DRY" = 1 ]; then echo "[dry-run] $*"; else "$@"; fi; }
[ "$(id -u)" -eq 0 ] || [ "$CMD" = verify ] || fail "run as root: sudo bash $0 $CMD"
id "$PROXY_USER" >/dev/null 2>&1 || fail "user $PROXY_USER missing"

describe() {
  say "== current proxy (structure only)"
  systemctl show xray.service -p ActiveState -p UnitFileState -p User 2>/dev/null | tr '\n' ' '; echo
  ss -Hltnu 2>/dev/null | awk '$5 ~ /^127\.0\.0\.1:108(08|09)$/ {print "listen  " $1 " " $5}'
  python3 -I "$GEN" describe --xray "$XRAY_CFG"
  say "== egress lock tables (names only)"
  nft list tables 2>/dev/null | sed 's/^/  /'
  for t in $(nft list tables 2>/dev/null | awk '/roxira/ {print $2" "$3}' | tr ' ' ':'); do
    nft list table ${t%%:*} ${t##*:} 2>/dev/null | grep -oE 'meta skuid [^ ]+|policy [a-z]+' | sort -u | sed "s/^/  ${t##*:}: /"
  done
}

verify() { # verify <http-port> [socks-port]: codes + timings; non-zero exit when a required host fails
  local p="$1" s="${2:-}" bad=0 h code t
  say "== verify through 127.0.0.1:$p"
  for h in https://api.github.com/zen https://pipelines.actions.githubusercontent.com/ https://ghcr.io/v2/ \
           https://public.ecr.aws/v2/ https://pypi.org/simple/uv/ https://registry.npmjs.org/@nestjs%2Fcore \
           https://api.anthropic.com/ https://openrouter.ai/api/v1/models https://www.gstatic.com/generate_204; do
    read -r code t < <(curl -s -o /dev/null -m 20 -x "http://127.0.0.1:$p" -w '%{http_code} %{time_total}\n' "$h" || echo "000 -")
    local host; host="$(echo "$h" | cut -d/ -f3)"
    if [ "$code" = 000 ]; then echo "FAIL  $host"; bad=$((bad+1)); else printf 'OK    %-40s %s %ss\n' "$host" "$code" "$t"; fi
  done
  read -r code sp < <(curl -s -o /dev/null -m 60 -x "http://127.0.0.1:$p" -w '%{http_code} %{speed_download}\n' \
      'https://speed.cloudflare.com/__down?bytes=10000000' || echo "000 0")
  echo "INFO  10 MB download: code=$code $(awk -v b="$sp" 'BEGIN{printf "%.1f Mbit/s", b*8/1e6}')"
  if [ -n "$s" ]; then
    code="$(curl -s -o /dev/null -m 20 --socks5-hostname "127.0.0.1:$s" -w '%{http_code}' https://api.github.com/zen || echo 000)"
    [ "$code" = 000 ] && { echo "FAIL  socks 127.0.0.1:$s"; bad=$((bad+1)); } || echo "OK    socks 127.0.0.1:$s -> $code"
  fi
  return "$bad"
}

probe_each() { # probe_each <primary-port> <hy2-port>: each outbound on its own; returns failed legs
  local n tag p code t legs=0
  for n in "primary:$1" "hy2:$2"; do
    tag="${n%%:*}"; p="${n##*:}"
    read -r code t < <(curl -s -o /dev/null -m 15 -x "http://127.0.0.1:$p" -w '%{http_code} %{time_total}\n' \
        https://www.gstatic.com/generate_204 || echo "000 -")
    if [ "$code" = 000 ]; then echo "FAIL  outbound $tag alone"; legs=$((legs+1)); else echo "OK    outbound $tag alone: $code ${t}s"; fi
  done
  return "$legs"
}

direct_check() { # direct_check <http-port> <config>: the direct-suffix test URL must leave via "direct"
  local p="$1" cfg="$2" u host
  u="$(cat "$ETC/direct-test-url" 2>/dev/null || true)"
  [ -n "$u" ] || { echo "SKIP  direct check (no $ETC/direct-test-url)"; return 0; }
  host="$(echo "$u" | cut -d/ -f3)"
  curl -s -o /dev/null -m 12 --limit-rate 2k -x "http://127.0.0.1:$p" "$u" & local c=$!
  sleep 3
  local chain
  chain="$(python3 -I - "$cfg" "$host" <<'PY'
import json, sys, urllib.request
cfg = json.load(open(sys.argv[1])); api = cfg["experimental"]["clash_api"]
req = urllib.request.Request(f"http://{api['external_controller']}/connections",
                             headers={"Authorization": f"Bearer {api['secret']}"})
conns = json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5)).get("connections") or []
hits = [c for c in conns if (c.get("metadata", {}).get("host") or "").endswith(sys.argv[2])]
print(",".join(sorted({c["chains"][0] for c in hits if c.get("chains")})) or "none-seen")
PY
)" || chain=error
  kill "$c" 2>/dev/null || true; wait "$c" 2>/dev/null || true
  [ "$chain" = direct ] && echo "OK    direct-suffix test host leaves via: direct" || echo "WARN  direct-suffix test host chain: $chain"
}

build_cfg() { # build_cfg <out> <http> <socks> <probes> <api>
  python3 -I "$GEN" build --xray "$XRAY_CFG" --hy2 "$ETC/hy2.json" --direct-suffixes "$ETC/direct-suffixes.txt" \
    --out "$1" --http-port "$2" --socks-port "$3" --probe-ports "$4" --api-port "$5" --group "$PROXY_USER"
  runuser -u "$PROXY_USER" -- "$BIN" check -c "$1" && ok "sing-box check $1 (as $PROXY_USER)"
}

install_unit() { # install_unit <name>
  if cmp -s "$HERE/$1" "/etc/systemd/system/$1" 2>/dev/null; then ok "/etc/systemd/system/$1"; return; fi
  run install -m 0644 "$HERE/$1" "/etc/systemd/system/$1"
  run systemctl daemon-reload
}

case "$CMD" in
  describe) describe ;;

  prepare)
    [ -n "${DIRECT_SUFFIXES:-}" ] || fail "set DIRECT_SUFFIXES (comma list of domain suffixes that go direct)"
    say "== 1. sing-box $VER binary (sha256 pinned)"
    if [ -x "$BIN" ] && "$BIN" version 2>/dev/null | grep -q "version $VER\$"; then ok "$BIN $VER"; else
      tmp="$(mktemp -d)"
      run curl -fsSL -m 600 -x "$CUR_PROXY" -o "$tmp/sb.tgz" "$URL"
      if [ "$DRY" = 0 ]; then
        echo "$SHA  $tmp/sb.tgz" | sha256sum -c --quiet || fail "sha256 mismatch, not installed"
        tar -xzf "$tmp/sb.tgz" -C "$tmp"
        install -o root -g root -m 0755 "$tmp/sing-box-$VER-linux-amd64/sing-box" "$BIN"
        ok "installed $BIN ($("$BIN" version | head -1))"
      fi
      rm -rf "$tmp"
    fi
    say "== 2. $ETC (root, group $PROXY_USER, 0750)"
    run install -d -o root -g "$PROXY_USER" -m 0750 "$ETC"
    if [ "$DRY" = 0 ]; then
      ( umask 027; echo "$DIRECT_SUFFIXES" | tr ',' '\n' > "$ETC/direct-suffixes.txt" )
      [ -n "${DIRECT_TEST_URL:-}" ] && ( umask 027; printf '%s\n' "$DIRECT_TEST_URL" > "$ETC/direct-test-url" )
      chgrp "$PROXY_USER" "$ETC"/direct-suffixes.txt "$ETC"/direct-test-url 2>/dev/null || true
      ok "direct suffixes: $(wc -l < "$ETC/direct-suffixes.txt") entries"
    fi
    say "== 3. Hysteria2 JSON (one line from the Mac clipboard, input hidden)"
    if [ "$DRY" = 1 ]; then echo "[dry-run] read -rs into $ETC/hy2.json (0600 root)"; exit 0; fi
    printf 'paste now, then Enter: '
    IFS= read -rs HY2; echo
    ( umask 077; printf '%s' "$HY2" > "$ETC/hy2.json" ); unset HY2
    python3 -I - "$ETC/hy2.json" <<'PY' || fail "hy2.json is not the expected JSON: paste again (prepare)"
import json, sys
h = json.load(open(sys.argv[1]))
need = ("server", "server_ports", "hop_interval", "password", "obfs", "tls")
miss = [k for k in need if k not in h]
assert not miss, miss
print(f"OK    hy2.json: keys ok, server_ports={len(h['server_ports'])} range(s), obfs={h['obfs'].get('type')}, "
      f"tls={'on' if h['tls'].get('enabled') else 'off'}, bandwidth={'set' if 'up_mbps' in h else 'BBR'}")
PY
    ;;

  test)
    [ -f "$ETC/hy2.json" ] || fail "run prepare first"
    if [ "$DRY" = 1 ]; then echo "[dry-run] build $ETC/sing-box-test.json (10819/10818, probes 10822/10823, api 9096), start roxira-singbox-test"; exit 0; fi
    build_cfg "$ETC/sing-box-test.json" 10819 10818 10822,10823 9096
    install_unit roxira-singbox-test.service
    systemctl restart roxira-singbox-test.service
    sleep 4
    systemctl is-active --quiet roxira-singbox-test.service && ok "roxira-singbox-test active" || fail "test unit not active: journalctl -u roxira-singbox-test -n 20"
    rm -f "$ETC/test.pass"
    rc=0; verify 10819 10818 || rc=$?
    legs=0; probe_each 10822 10823 || legs=$?
    direct_check 10819 "$ETC/sing-box-test.json"
    sleep 62; python3 -I "$GEN" status --config "$ETC/sing-box-test.json" || true
    [ "$rc" = 0 ] || fail "$rc required host(s) failed on the test port (xray untouched)"
    if [ "$legs" != 0 ] && [ "${ALLOW_ONE_LEG:-0}" != 1 ]; then
      fail "$legs outbound(s) failed alone: one working leg is a single path again (xray untouched; ALLOW_ONE_LEG=1 overrides)"
    fi
    date -u +%FT%TZ > "$ETC/test.pass"
    say "== test PASS (xray untouched; next: switch)"
    ;;

  switch)
    [ -f "$ETC/test.pass" ] && [ "$ETC/test.pass" -nt "$ETC/hy2.json" ] || fail "run test first (it must PASS)"
    if [ "$DRY" = 1 ]; then
      echo "[dry-run] build $ETC/sing-box.json (10809/10808, probes 10820/10821, api 9095); install roxira-singbox.service"
      echo "[dry-run] systemctl stop roxira-singbox-test; systemctl disable xray; systemctl enable --now roxira-singbox (Conflicts stops xray)"
      echo "[dry-run] verify 10809/10808; on failure: rollback (sing-box off, xray on)"; exit 0
    fi
    build_cfg "$ETC/sing-box.json" 10809 10808 10820,10821 9095
    install_unit roxira-singbox.service
    systemctl stop roxira-singbox-test.service 2>/dev/null || true
    systemctl disable xray.service
    systemctl enable roxira-singbox.service
    systemctl start roxira-singbox.service
    sleep 4
    rc=0
    systemctl is-active --quiet roxira-singbox.service || rc=99
    [ "$rc" = 0 ] && { verify 10809 10808 || rc=$?; }
    if [ "$rc" != 0 ]; then
      echo "FAIL  after switch (rc=$rc): rolling back"
      systemctl disable --now roxira-singbox.service || true
      systemctl enable --now xray.service
      sleep 2; verify 10809 10808 || true
      fail "rolled back to xray; nothing deleted"
    fi
    probe_each 10820 10821 || echo "WARN  a leg failed after the switch: the group still serves; check: sudo bash $0 status"
    direct_check 10809 "$ETC/sing-box.json"
    echo "NOTE  an old /usr/local/bin/box-proxy restarts xray on 'on' (Conflicts stops sing-box): install the v2-aware copy from proxy/box-proxy first. Rollback: $0 rollback"
    say "== switch PASS. xray is stopped and disabled, not deleted. Rollback: sudo bash $0 rollback"
    ;;

  verify) verify "${2:-10809}" "${3:-10808}" ;;
  status) python3 -I "$GEN" status --config "$ETC/sing-box.json" ;;

  rollback)
    run systemctl disable --now roxira-singbox.service
    run systemctl enable --now xray.service
    [ "$DRY" = 1 ] || { sleep 2; verify 10809 10808 || true; }
    ;;

  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
