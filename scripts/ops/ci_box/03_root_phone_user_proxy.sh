#!/bin/bash
# roxira-ci root setup, part 3: voice user, box-proxy reinstalled from proxy/box-proxy ("install" = config JSON on stdin).
set -u
echo "== phone user (the name 'voice' is a system group on Ubuntu)"
U=phone
id $U >/dev/null 2>&1 || useradd -m -s /bin/bash $U
install -d -m 700 -o $U -g $U /home/$U/.ssh
install -m 600 -o $U -g $U /home/mahan/.ssh/authorized_keys /home/$U/.ssh/authorized_keys
usermod -aG docker $U; loginctl enable-linger $U
[ -d /srv/data/voice ] && mv /srv/data/voice /srv/data/phone 2>/dev/null; install -d -m 750 -o $U -g $U /srv/data/phone
id $U
echo "== box-proxy install"
# box-proxy: one canonical, v2-aware copy (scripts/ops/ci_box/proxy/box-proxy), installed root-owned.
BOX_PROXY_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/proxy/box-proxy"
if [ -s "$BOX_PROXY_SRC" ] && bash -n "$BOX_PROXY_SRC"; then
  install -m 755 -o root -g root "$BOX_PROXY_SRC" /usr/local/bin/box-proxy
else
  echo "box-proxy source missing or invalid: $BOX_PROXY_SRC"; exit 1
fi
echo "SETUP3 DONE"
