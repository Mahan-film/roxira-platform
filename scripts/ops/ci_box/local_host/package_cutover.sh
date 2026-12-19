#!/usr/bin/env bash
# Build a secret-free tarball of scripts/ops/ci_box/local_host/ for transfer to roxira-ci.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_TAR="${1:-/tmp/roxira-local-host-kit.tar.gz}"

python3 "${SCRIPT_DIR}/package_cutover_kit.py" "$SCRIPT_DIR" "$OUT_TAR"
