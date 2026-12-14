"""Unit tests for worktree dependency hydrator, single-process fresh-db revert, and quiet local_ci."""
from __future__ import annotations

import hashlib
import os
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HYDRATE = ROOT / "scripts/dev/hydrate_worktree_deps.sh"
FRESH_DB = ROOT / "scripts/dev/fresh_db_migrate.sh"
REVERT_CJS = ROOT / "scripts/dev/revert_all_migrations.cjs"
LOCAL_CI = ROOT / "scripts/dev/local_ci.sh"


def test_scripts_syntax_valid() -> None:
    for sh in (HYDRATE, FRESH_DB, LOCAL_CI):
        res = subprocess.run(["bash", "-n", str(sh)], capture_output=True, text=True, check=False)
        assert res.returncode == 0, f"{sh}: {res.stderr}"
    js = subprocess.run(["node", "--check", str(REVERT_CJS)], capture_output=True, text=True, check=False)
    assert js.returncode == 0, js.stderr


def test_hydrate_seeds_cache_replaces_symlink_seals_files_and_keeps_cache_writable(tmp_path: Path) -> None:
    cache_root = tmp_path / "golden-cache"
    seed_nm = tmp_path / "seed_nm"
    (seed_nm / "next").mkdir(parents=True)
    (seed_nm / "next" / "package.json").write_text('{"name":"next","version":"16.5.1"}\n', encoding="utf-8")
    (seed_nm / ".cache").mkdir()
    (seed_nm / ".cache" / "stale.tmp").write_text("old", encoding="utf-8")

    # Worktree 1: has a symlinked node_modules (the Turbopack failure mode)
    wt1 = tmp_path / "wt1" / "app"
    wt1.mkdir(parents=True)
    lock_v1 = '{"name":"app","lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}\n'
    (wt1 / "package-lock.json").write_text(lock_v1, encoding="utf-8")
    (wt1 / "node_modules").symlink_to(seed_nm)

    r1 = subprocess.run(
        ["bash", str(HYDRATE), str(wt1), "--cache-root", str(cache_root), "--seed-from", str(seed_nm), "--no-install"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert r1.returncode == 0, r1.stdout + r1.stderr

    nm1 = wt1 / "node_modules"
    assert nm1.is_dir() and not nm1.is_symlink()
    pkg1 = nm1 / "next" / "package.json"
    assert pkg1.is_file()
    # Files must be read-only (a-w) to protect shared hardlinked inodes
    mode = stat.S_IMODE(pkg1.stat().st_mode)
    assert (mode & 0o222) == 0, f"expected read-only file mode, got {oct(mode)}"
    # Private .cache inside node_modules must exist, be clean (no stale.tmp), and be writable
    cache_dir1 = nm1 / ".cache"
    assert cache_dir1.is_dir()
    assert not (cache_dir1 / "stale.tmp").exists()
    (cache_dir1 / "eslint.cache").write_text("ok", encoding="utf-8")

    expected_hash = hashlib.sha256(lock_v1.encode("utf-8")).hexdigest()
    assert (nm1 / ".roxira-lock-hash").read_text(encoding="utf-8").strip() == expected_hash

    # Worktree 2: hydrates purely from golden cache without --seed-from or network
    wt2 = tmp_path / "wt2" / "app"
    wt2.mkdir(parents=True)
    (wt2 / "package-lock.json").write_text(lock_v1, encoding="utf-8")
    r2 = subprocess.run(
        ["bash", str(HYDRATE), str(wt2), "--cache-root", str(cache_root), "--no-install"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert r2.returncode == 0, r2.stdout + r2.stderr
    nm2 = wt2 / "node_modules"
    assert nm2.is_dir() and not nm2.is_symlink()
    assert not (nm2 / ".cache" / "eslint.cache").exists()
    (nm2 / ".cache" / "next-swc.cache").write_text("isolated", encoding="utf-8")

    # Idempotent re-run hits fast up-to-date path
    r3 = subprocess.run(
        ["bash", str(HYDRATE), str(wt2), "--cache-root", str(cache_root), "--no-install"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert r3.returncode == 0, r3.stdout + r3.stderr
    assert "up-to-date" in r3.stdout

    # Cache miss with --no-install fails cleanly when lockfile hash changes
    (wt2 / "package-lock.json").write_text('{"name":"app","lockfileVersion":3,"v":2}\n', encoding="utf-8")
    r4 = subprocess.run(
        ["bash", str(HYDRATE), str(wt2), "--cache-root", str(cache_root), "--no-install"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert r4.returncode != 0
    assert "cache miss" in r4.stderr


def test_fresh_db_and_local_ci_contracts() -> None:
    fresh_text = FRESH_DB.read_text(encoding="utf-8")
    assert '--tmpfs /var/lib/postgresql/data:rw,size=512m' in fresh_text
    assert '-c fsync=off' in fresh_text
    assert '-c synchronous_commit=off' in fresh_text
    assert '-c full_page_writes=off' in fresh_text
    assert 'trap cleanup EXIT INT TERM' in fresh_text
    assert '127.0.0.1:${REQUESTED_PORT}:5432' in fresh_text
    assert 'revert_all_migrations.cjs' in fresh_text
    assert 'for i in $(seq 1 "$total")' not in fresh_text

    ci_text = LOCAL_CI.read_text(encoding="utf-8")
    assert 'hydrate_worktree_deps.sh' in ci_text
    assert 'npm run lint -- --quiet' in ci_text
    assert 'run_oxlint_summary' in ci_text
    assert '"$ROOT/' not in ci_text
