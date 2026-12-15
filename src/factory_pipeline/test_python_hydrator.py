from __future__ import annotations

import subprocess
from pathlib import Path

from src.factory_pipeline import python_hydrator


def _make_fake_venv(venv_dir: Path) -> None:
    bin_dir = venv_dir / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    for name in ("python", "pytest", "ruff"):
        f = bin_dir / name
        f.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        f.chmod(0o755)


def test_compute_lock_hash_is_deterministic_and_sensitive_to_changes(tmp_path):
    (tmp_path / "ci").mkdir()
    (tmp_path / "ci" / "requirements-test.txt").write_text("pytest>=9.1\n", encoding="utf-8")
    h1 = python_hydrator.compute_lock_hash(tmp_path)
    h2 = python_hydrator.compute_lock_hash(tmp_path)
    assert h1 == h2 and len(h1) == 16
    (tmp_path / "ci" / "requirements-test.txt").write_text("pytest>=9.2\n", encoding="utf-8")
    assert python_hydrator.compute_lock_hash(tmp_path) != h1


def test_hydrate_reuses_matching_worktree_venv_without_running_uv(tmp_path):
    (tmp_path / "uv.lock").write_text("version = 1\n", encoding="utf-8")
    _make_fake_venv(tmp_path / ".venv")
    lock_hash = python_hydrator.compute_lock_hash(tmp_path)
    (tmp_path / ".venv" / ".roxira-py-lock-hash").write_text(lock_hash + "\n", encoding="utf-8")

    calls: list[list[str]] = []
    res = python_hydrator.hydrate_python_worktree(
        tmp_path,
        runner=lambda args, **kw: calls.append(list(args)) or subprocess.CompletedProcess(args, 0, "", ""),
        uv_finder=lambda env: "/usr/local/bin/uv",
    )
    assert res.ok is True
    assert res.strategy == "worktree-venv-cached"
    assert calls == []


def test_hydrate_uses_uv_sync_frozen_with_hardlink_cache(tmp_path):
    (tmp_path / "uv.lock").write_text("version = 1\n", encoding="utf-8")
    seen_env: dict[str, str] = {}
    seen_cmd: list[str] = []

    def fake_runner(args, cwd=None, env=None, timeout=None):
        seen_cmd.extend(args)
        if env:
            seen_env.update(env)
        _make_fake_venv(tmp_path / ".venv")
        return subprocess.CompletedProcess(args, 0, "synced", "")

    cache_dir = tmp_path / "uv-cache"
    res = python_hydrator.hydrate_python_worktree(
        tmp_path,
        cache_dir=cache_dir,
        env={"PATH": "/usr/bin"},
        runner=fake_runner,
        uv_finder=lambda env: "/home/test/.local/bin/uv",
    )
    assert res.ok is True
    assert res.strategy == "uv-sync-frozen"
    assert seen_cmd[:3] == ["/home/test/.local/bin/uv", "sync", "--frozen"]
    assert seen_env["UV_CACHE_DIR"] == str(cache_dir)
    assert seen_env["UV_LINK_MODE"] == "hardlink"
    assert (tmp_path / ".venv" / ".roxira-py-lock-hash").is_file()


def test_hydrate_falls_back_to_local_cached_venv_when_uv_absent(tmp_path):
    local_venv = tmp_path / "shared-venv"
    _make_fake_venv(local_venv)
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / "pyproject.toml").write_text("[project]\nname='x'\n", encoding="utf-8")

    res = python_hydrator.hydrate_python_worktree(
        wt,
        env={"PATH": "/usr/bin", "ROXIRA_PY_VENV": str(local_venv)},
        uv_finder=lambda env: "",
    )
    assert res.ok is True
    assert res.strategy == "local-venv-cache"
    assert res.venv_dir == str(local_venv)
    assert res.python_bin == str(local_venv / "bin" / "python")
def test_hydrate_skips_stale_worktree_venv_and_falls_back_to_host_venv(tmp_path):
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / "uv.lock").write_text("version = 2\n", encoding="utf-8")
    _make_fake_venv(wt / ".venv")
    (wt / ".venv" / ".roxira-py-lock-hash").write_text("stale-hash-0000\n", encoding="utf-8")

    host_venv = tmp_path / "host-venv"
    _make_fake_venv(host_venv)

    def failing_uv(args, cwd=None, env=None, timeout=None):
        return subprocess.CompletedProcess(args, 1, "", "uv sync failed offline")

    res = python_hydrator.hydrate_python_worktree(
        wt,
        env={"PATH": "/usr/bin", "ROXIRA_PY_VENV": str(host_venv)},
        runner=failing_uv,
        uv_finder=lambda env: "/usr/local/bin/uv",
    )
    assert res.ok is True
    assert res.strategy == "local-venv-cache"
    assert res.venv_dir == str(host_venv)
    assert res.venv_dir != str(wt / ".venv")


def test_hydrate_does_not_return_stale_worktree_venv_when_no_host_venv_exists(tmp_path, monkeypatch):
    monkeypatch.setattr(python_hydrator, "DEFAULT_VENV_CANDIDATES", ())
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / "uv.lock").write_text("version = 2\n", encoding="utf-8")
    _make_fake_venv(wt / ".venv")
    (wt / ".venv" / ".roxira-py-lock-hash").write_text("stale-hash-0000\n", encoding="utf-8")

    res = python_hydrator.hydrate_python_worktree(
        wt,
        env={"PATH": "/usr/bin"},
        uv_finder=lambda env: "",
    )
    assert res.ok is False
    assert res.strategy == "unavailable"
    assert res.venv_dir == ""
