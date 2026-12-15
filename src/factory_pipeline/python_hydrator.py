"""Fast, lockfile-hashed Python environment hydrator for Factory v2 worktrees.

Prefers `uv` (Rust, MIT/Apache-2.0) with a shared read-only cache (`UV_CACHE_DIR`,
hardlink/reflink link mode) and falls back cleanly to reusing the host's pre-built
Roxira virtualenv (e.g. `/home/mahanfilms/venvs/roxira`) when `uv` is not installed
or offline. Never mutates `pyproject.toml`, `uv.lock`, or `ci/requirements-test.txt`.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

DEFAULT_UV_CACHE_DIR = Path.home() / ".cache" / "roxira-uv"
DEFAULT_VENV_CANDIDATES: tuple[str, ...] = (
    "/home/mahanfilms/venvs/roxira",
    str(Path.home() / "venvs" / "roxira"),
)
LOCKFILE_CANDIDATES: tuple[str, ...] = (
    "uv.lock",
    "ci/requirements-test.txt",
    "pyproject.toml",
)


@dataclass(frozen=True)
class HydrateResult:
    ok: bool
    strategy: str
    python_bin: str
    venv_dir: str
    lock_hash: str
    duration_secs: float
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _run(
    args: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=str(cwd) if cwd else None,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def compute_lock_hash(repo_dir: Path) -> str:
    """Compute a deterministic sha256 digest over the repository's Python dependency specs."""
    h = hashlib.sha256()
    found = False
    for rel in LOCKFILE_CANDIDATES:
        p = repo_dir / rel
        if p.is_file():
            found = True
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            h.update(p.read_bytes())
            h.update(b"\0")
    if not found:
        return "no-lockfile"
    return h.hexdigest()[:16]


def find_uv_binary(env: Mapping[str, str] | None = None) -> str:
    """Locate `uv` in PATH or standard user-space directories (never requires sudo)."""
    env = os.environ if env is None else env
    path_hit = shutil.which("uv", path=env.get("PATH"))
    if path_hit:
        return path_hit
    for candidate in (
        Path.home() / ".local" / "bin" / "uv",
        Path.home() / ".cargo" / "bin" / "uv",
        Path("/opt/homebrew/bin/uv"),
        Path("/usr/local/bin/uv"),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return ""


def find_healthy_local_venv(
    worktree_dir: Path,
    *,
    extra_candidates: tuple[str, ...] = (),
    env: Mapping[str, str] | None = None,
    include_worktree_venv: bool = False,
) -> Path | None:
    """Find an existing host virtualenv containing python, pytest, and ruff.

    Skips `worktree_dir / ".venv"` by default so a stale or failed worktree venv
    is never mistakenly returned as a healthy fallback.
    """
    env = os.environ if env is None else env
    worktree_venv_resolved = (worktree_dir / ".venv").resolve()
    candidates: list[Path] = []
    if include_worktree_venv:
        candidates.append(worktree_dir / ".venv")
    env_override = (env.get("ROXIRA_PY_VENV") or env.get("LOCAL_CI_VENV") or "").strip()
    if env_override:
        candidates.append(Path(env_override))
    for item in extra_candidates:
        candidates.append(Path(item))
    for item in DEFAULT_VENV_CANDIDATES:
        candidates.append(Path(item))

    seen: set[str] = set()
    for cand in candidates:
        resolved = cand.resolve()
        if not include_worktree_venv and resolved == worktree_venv_resolved:
            continue
        key = str(resolved)
        if key in seen:
            continue
        seen.add(key)
        py = cand / "bin" / "python"
        pt = cand / "bin" / "pytest"
        rf = cand / "bin" / "ruff"
        if py.is_file() and pt.is_file() and rf.is_file():
            return cand
    return None


def hydrate_python_worktree(
    worktree_dir: Path,
    *,
    cache_dir: Path = DEFAULT_UV_CACHE_DIR,
    prefer_uv: bool = True,
    env: Mapping[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] = _run,
    uv_finder: Callable[[Mapping[str, str] | None], str] = find_uv_binary,
) -> HydrateResult:
    """Prepare a fast Python runtime for a Factory worktree without touching root lockfiles.

    Order:
      1. Already hydrated `.venv` inside worktree matching `lock_hash` -> instant reuse.
      2. If `uv` is available and `uv.lock` or `ci/requirements-test.txt` exists ->
         `uv sync --frozen` (or `uv venv` + `uv pip install`) backed by `UV_CACHE_DIR`
         using `UV_LINK_MODE=hardlink`.
      3. Fallback to a healthy pre-built local virtualenv (e.g. `/home/mahanfilms/venvs/roxira`)
         for sub-millisecond zero-network activation.
    """
    t0 = time.monotonic()
    env_map = dict(os.environ if env is None else env)
    lock_hash = compute_lock_hash(worktree_dir)
    target_venv = worktree_dir / ".venv"
    stamp_file = target_venv / ".roxira-py-lock-hash"

    # 1. Fast path: worktree .venv already matches lock hash
    if (
        (target_venv / "bin" / "python").is_file()
        and (target_venv / "bin" / "pytest").is_file()
        and stamp_file.is_file()
        and stamp_file.read_text(encoding="utf-8", errors="ignore").strip() == lock_hash
    ):
        return HydrateResult(
            ok=True,
            strategy="worktree-venv-cached",
            python_bin=str(target_venv / "bin" / "python"),
            venv_dir=str(target_venv),
            lock_hash=lock_hash,
            duration_secs=round(time.monotonic() - t0, 3),
            detail="up-to-date worktree .venv",
        )

    # 2. Rust `uv` hydration using shared hardlink cache (zero mutation of uv.lock/pyproject.toml)
    uv_bin = uv_finder(env_map) if prefer_uv else ""
    if uv_bin:
        uv_env = dict(env_map)
        uv_env["UV_CACHE_DIR"] = str(cache_dir)
        uv_env["UV_LINK_MODE"] = "hardlink"
        uv_env["UV_PROJECT_ENVIRONMENT"] = str(target_venv)

        if (worktree_dir / "uv.lock").is_file():
            cmd = [uv_bin, "sync", "--frozen", "--no-dev", "--directory", str(worktree_dir)]
            res = runner(cmd, cwd=worktree_dir, env=uv_env, timeout=180)
            if res.returncode == 0 and (target_venv / "bin" / "python").is_file():
                stamp_file.write_text(lock_hash + "\n", encoding="utf-8")
                return HydrateResult(
                    ok=True,
                    strategy="uv-sync-frozen",
                    python_bin=str(target_venv / "bin" / "python"),
                    venv_dir=str(target_venv),
                    lock_hash=lock_hash,
                    duration_secs=round(time.monotonic() - t0, 3),
                    detail=f"hydrated via uv ({uv_bin}) using hardlink cache {cache_dir}",
                )
        elif (worktree_dir / "ci" / "requirements-test.txt").is_file():
            res_venv = runner([uv_bin, "venv", str(target_venv)], cwd=worktree_dir, env=uv_env, timeout=60)
            if res_venv.returncode == 0:
                res_pip = runner(
                    [
                        uv_bin,
                        "pip",
                        "install",
                        "--python",
                        str(target_venv / "bin" / "python"),
                        "-r",
                        str(worktree_dir / "ci" / "requirements-test.txt"),
                    ],
                    cwd=worktree_dir,
                    env=uv_env,
                    timeout=180,
                )
                if res_pip.returncode == 0 and (target_venv / "bin" / "python").is_file():
                    stamp_file.write_text(lock_hash + "\n", encoding="utf-8")
                    return HydrateResult(
                        ok=True,
                        strategy="uv-pip-requirements",
                        python_bin=str(target_venv / "bin" / "python"),
                        venv_dir=str(target_venv),
                        lock_hash=lock_hash,
                        duration_secs=round(time.monotonic() - t0, 3),
                        detail=f"hydrated via uv pip ({uv_bin})",
                    )

    # 3. Zero-network local cache venv fallback (e.g. /home/mahanfilms/venvs/roxira)
    local_venv = find_healthy_local_venv(worktree_dir, env=env_map, include_worktree_venv=False)
    if local_venv is not None:
        return HydrateResult(
            ok=True,
            strategy="local-venv-cache",
            python_bin=str(local_venv / "bin" / "python"),
            venv_dir=str(local_venv),
            lock_hash=lock_hash,
            duration_secs=round(time.monotonic() - t0, 3),
            detail=f"reused healthy local venv at {local_venv}",
        )

    return HydrateResult(
        ok=False,
        strategy="unavailable",
        python_bin="",
        venv_dir="",
        lock_hash=lock_hash,
        duration_secs=round(time.monotonic() - t0, 3),
        detail="neither uv nor a pre-built local venv with pytest+ruff was found",
    )
