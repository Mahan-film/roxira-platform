#!/usr/bin/env bash
# Hydrate node_modules into a git worktree from a lockfile-hashed golden cache.
#
# Why: Next.js 16+ Turbopack rejects symlinked node_modules whose realpath lies
# outside the worktree root. Copying from a sha256(package-lock.json)-keyed
# golden cache via APFS CoW clones (macOS `cp -cR`), reflinks (`cp --reflink=always`),
# or ext4 hardlinks (`cp -al`) hydrates in ~1-2s with ~0 extra disk while keeping
# real paths inside the worktree.
#
# Safety:
# - Files in the golden cache are sealed read-only (`a-w`) so hardlinked inodes
#   cannot be corrupted across worktrees; directories stay owner-writable (`u+rwx`).
# - Each worktree gets its own private writable `node_modules/.cache` directory
#   so ESLint / Next / TypeScript / Jest never hit EACCES.
# - Any pre-existing symlinked `node_modules` is replaced with a real tree.
#
# Usage:
#   scripts/dev/hydrate_worktree_deps.sh <app_dir> [--cache-root DIR] [--seed-from DIR] [--no-install]
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/dev/hydrate_worktree_deps.sh <app_dir> [options]

Options:
  --cache-root DIR   Golden cache root (default: ${ROXIRA_NM_CACHE_ROOT:-$HOME/.cache/roxira-nm})
  --seed-from DIR    Optional existing node_modules directory to seed the cache on miss
  --no-install       Fail on cache miss instead of running npm ci
  -h, --help         Show this help
EOF
}

APP_DIR=""
CACHE_ROOT="${ROXIRA_NM_CACHE_ROOT:-$HOME/.cache/roxira-nm}"
SEED_FROM=""
NO_INSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --cache-root) CACHE_ROOT="${2:?missing --cache-root value}"; shift 2 ;;
    --seed-from)  SEED_FROM="${2:?missing --seed-from value}"; shift 2 ;;
    --no-install) NO_INSTALL=1; shift ;;
    -h|--help)    usage; exit 0 ;;
    -*)           echo "[hydrate] unknown flag: $1" >&2; usage >&2; exit 2 ;;
    *)            if [ -z "$APP_DIR" ]; then APP_DIR="$1"; else echo "[hydrate] unexpected arg: $1" >&2; exit 2; fi; shift ;;
  esac
done

[ -n "$APP_DIR" ] || { echo "[hydrate] missing <app_dir>" >&2; usage >&2; exit 2; }
APP_DIR="$(cd "$APP_DIR" && pwd)"
LOCK_FILE="$APP_DIR/package-lock.json"
[ -f "$LOCK_FILE" ] || { echo "[hydrate] missing lockfile: $LOCK_FILE" >&2; exit 1; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1"
  fi
}

LOCK_HASH="$(sha256_file "$LOCK_FILE")"
SHORT_HASH="${LOCK_HASH:0:16}"

# Stable app slug based on repo-relative path when available
APP_SLUG="$(basename "$APP_DIR")"
if [ "$APP_SLUG" = "frontend" ] && [ "$(basename "$(dirname "$APP_DIR")")" = "enterprise_hub" ]; then
  APP_SLUG="enterprise-hub-frontend"
elif [ "$APP_SLUG" = "enterprise_hub" ]; then
  APP_SLUG="enterprise-hub"
fi

TARGET_NM="$APP_DIR/node_modules"
STAMP_FILE="$TARGET_NM/.roxira-lock-hash"
GOLDEN_DIR="$CACHE_ROOT/$APP_SLUG/$LOCK_HASH"
GOLDEN_NM="$GOLDEN_DIR/node_modules"
GOLDEN_READY="$GOLDEN_DIR/.ready"

# Fast-path: already hydrated with a real directory matching this exact lockfile hash
if [ -d "$TARGET_NM" ] && [ ! -L "$TARGET_NM" ] && [ -f "$STAMP_FILE" ]; then
  if [ "$(cat "$STAMP_FILE" 2>/dev/null || true)" = "$LOCK_HASH" ]; then
    mkdir -p "$TARGET_NM/.cache"
    chmod u+rwx "$TARGET_NM" "$TARGET_NM/.cache" 2>/dev/null || true
    echo "[hydrate] up-to-date: $APP_SLUG ($SHORT_HASH)"
    exit 0
  fi
fi

# Always remove symlinked node_modules (Next.js 16 Turbopack rejects external symlinks)
if [ -L "$TARGET_NM" ]; then
  rm -f "$TARGET_NM"
fi

# Clone helper (macOS APFS CoW clone -> Linux reflink -> Linux ext4 hardlink -> plain copy)
clone_tree() {
  local src="$1"
  local dst="$2"
  local mode="copy"
  rm -rf "$dst"
  if [ "$(uname -s)" = "Darwin" ]; then
    if cp -cR "$src" "$dst" 2>/dev/null; then
      mode="apfs-clone"
    else
      rm -rf "$dst"
      cp -a "$src" "$dst"
      mode="copy"
    fi
  else
    if cp --reflink=always -a "$src" "$dst" 2>/dev/null; then
      mode="reflink"
    else
      rm -rf "$dst"
      if cp -al "$src" "$dst" 2>/dev/null; then
        mode="hardlink"
      else
        rm -rf "$dst"
        cp -a "$src" "$dst"
        mode="copy"
      fi
    fi
  fi
  echo "$mode"
}

seal_golden_cache() {
  local nm="$1"
  # Remove any shared .cache so every worktree creates its own writable .cache
  rm -rf "$nm/.cache" "$nm/.roxira-lock-hash"
  # Protect shared file inodes from in-place mutation while keeping directories owner-writable
  find "$nm" -type d -exec chmod u+rwx {} + 2>/dev/null || true
  find "$nm" -type f -exec chmod a-w {} + 2>/dev/null || true
}

# Look for an existing real node_modules in sibling worktrees whose lockfile hash matches
find_matching_seed() {
  local parent_wt
  parent_wt="$(dirname "$(dirname "$(dirname "$APP_DIR")")")"
  local rel_sub=""
  if [ "$APP_SLUG" = "enterprise-hub-frontend" ]; then
    rel_sub="output_apps/enterprise_hub/frontend"
  elif [ "$APP_SLUG" = "enterprise-hub" ]; then
    rel_sub="output_apps/enterprise_hub"
  else
    return 1
  fi
  for base in "$HOME/roxira-platform" "$HOME/roxira-wt"/* "$parent_wt"/*; do
    local cand_dir="$base/$rel_sub"
    [ -d "$cand_dir/node_modules" ] && [ ! -L "$cand_dir/node_modules" ] || continue
    [ -f "$cand_dir/package-lock.json" ] || continue
    if [ "$(sha256_file "$cand_dir/package-lock.json")" = "$LOCK_HASH" ]; then
      echo "$cand_dir/node_modules"
      return 0
    fi
  done
  return 1
}

# Populate golden cache if missing (atomic staging + lock dir to prevent races)
if [ ! -f "$GOLDEN_READY" ] || [ ! -d "$GOLDEN_NM" ]; then
  mkdir -p "$CACHE_ROOT/$APP_SLUG"
  LOCK_DIR="$CACHE_ROOT/$APP_SLUG/.lock-$LOCK_HASH"
  waited=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    waited=$((waited + 1))
    [ "$waited" -lt 300 ] || { echo "[hydrate] timed out waiting for cache lock $LOCK_DIR" >&2; exit 1; }
    sleep 1
  done
  trap 'rmdir "$LOCK_DIR" >/dev/null 2>&1 || true' EXIT

  if [ ! -f "$GOLDEN_READY" ] || [ ! -d "$GOLDEN_NM" ]; then
    STAGE_DIR="$CACHE_ROOT/$APP_SLUG/.stage-$LOCK_HASH-$$"
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"

    AUTO_SEED=""
    if [ -n "$SEED_FROM" ] && [ -d "$SEED_FROM" ]; then
      AUTO_SEED="$SEED_FROM"
    elif [ -d "$TARGET_NM" ] && [ ! -L "$TARGET_NM" ] && [ ! -f "$STAMP_FILE" ]; then
      # Existing real node_modules in this worktree without a stamp can seed the cache
      AUTO_SEED="$TARGET_NM"
    else
      AUTO_SEED="$(find_matching_seed 2>/dev/null || true)"
    fi

    if [ -n "$AUTO_SEED" ]; then
      echo "[hydrate] seeding golden cache for $APP_SLUG ($SHORT_HASH) from $AUTO_SEED"
      cp -a "$AUTO_SEED" "$STAGE_DIR/node_modules"
    else
      if [ "$NO_INSTALL" = "1" ]; then
        rm -rf "$STAGE_DIR"
        echo "[hydrate] cache miss for $APP_SLUG ($SHORT_HASH) and --no-install set" >&2
        exit 1
      fi
      echo "[hydrate] populating golden cache for $APP_SLUG ($SHORT_HASH) via npm ci"
      cp "$APP_DIR/package.json" "$STAGE_DIR/package.json"
      cp "$LOCK_FILE" "$STAGE_DIR/package-lock.json"
      NPM_FLAGS=(ci --no-audit --no-fund)
      [ "${ROXIRA_HYDRATE_IGNORE_SCRIPTS:-0}" = "1" ] && NPM_FLAGS+=(--ignore-scripts)
      (cd "$STAGE_DIR" && npm "${NPM_FLAGS[@]}")
      rm -f "$STAGE_DIR/package.json" "$STAGE_DIR/package-lock.json"
    fi

    seal_golden_cache "$STAGE_DIR/node_modules"
    date -u +"%Y-%m-%dT%H:%M:%SZ" > "$STAGE_DIR/.ready"
    rm -rf "$GOLDEN_DIR"
    mv "$STAGE_DIR" "$GOLDEN_DIR"
  fi
  rmdir "$LOCK_DIR" >/dev/null 2>&1 || true
  trap - EXIT
fi

# Hydrate into worktree
if [ -d "$TARGET_NM" ]; then
  # Ensure directories are writable before removal if an earlier partial run left read-only dirs
  chmod -R u+w "$TARGET_NM" 2>/dev/null || true
  rm -rf "$TARGET_NM"
fi

MODE="$(clone_tree "$GOLDEN_NM" "$TARGET_NM")"
mkdir -p "$TARGET_NM/.cache"
chmod u+rwx "$TARGET_NM" "$TARGET_NM/.cache" 2>/dev/null || true
printf '%s\n' "$LOCK_HASH" > "$STAMP_FILE"
echo "[hydrate] hydrated $APP_SLUG ($SHORT_HASH) via $MODE"
