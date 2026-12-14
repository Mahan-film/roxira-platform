#!/usr/bin/env python3
"""W10 phase 2 execution engine: turns one GitHub issue labelled `agent` into a PR.

Design lives in docs/AGENTS_WORKFORCE.md (sections 2-3, 6) and docs/STRATEGY.md (W10 row).

**Agent tasks run on GitHub Actions ephemeral runners (`.github/workflows/agent-task.yml`),
never on the production server.** A prior version of this design ran `opencode run` on
the always-on prod host with a broad shell-permission config and a copied-in environment,
which meant a model error or a prompt-injected issue body could reach the live `.env`,
`docker`, or anything else the host process could see. GitHub's ephemeral, single-job
runner is disposable, has no access to the production host or its secrets, and only ever
sees the two secrets the workflow explicitly gives it (a scoped OpenRouter key and the
job's own short-lived `GITHUB_TOKEN`). This module still contains all the actual logic
(budget, lock, denylist, prompt, git, checks, PR) and is unit tested directly; the
workflow is a thin, hardened wrapper around it. `task_worker.py` (the legacy
`task_queue.json` path on the server) and a direct `agent_runner.py` invocation on the
server both refuse to do a real run — see `is_github_actions_runtime()` below.

The short version:

  - Never pushes to `main`. On GitHub Actions (`AGENT_USE_WORKTREE=false`), the task
    branches directly in the ephemeral, single-use checkout. Locally/in tests
    (`AGENT_USE_WORKTREE=true`, the default), it uses a git worktree created *outside*
    the repo checkout instead — either way, on branch ``agent/<issue>-<slug>`` cut
    from ``origin/main``.
  - A cheap coding agent (OpenCode headless, OpenRouter DeepSeek tier) does the work
    with a prompt built from the issue plus the repo rules in AGENTS.md, given an
    *explicit, minimal* environment (`PATH`, `HOME`, `OPENROUTER_API_KEY` only) rather
    than a copy of the whole process environment — so it can't read `GITHUB_TOKEN` or
    anything else the wrapper process holds, even by accident.
  - The diff is gated: it must touch at least one file, must not touch the denylist
    (compose files, CI config, nginx/systemd config, .env*, auth or payment modules),
    and must pass ``py_compile`` (and ``ruff`` if installed). This check happens *after*
    the agent runs and *before* anything is pushed — it can't stop the agent process
    from reading a file mid-run, which is exactly why the sandboxing above (ephemeral
    runner, minimal env, no prod secrets in scope) is the real control, not the denylist.
  - On success: commit, push the branch (with an assertion that its name starts with
    ``agent/`` — never `main`), open a PR via the GitHub REST API, comment the PR link
    on the issue, label the issue ``agent-pr-open``.
  - On any failure: comment on the issue explaining why, and stop. Nothing is pushed.
  - A kill switch (``AGENT_ENABLED``, default off), a daily $ budget tracked in a JSONL
    ledger, and a concurrency cap gate every run. On GitHub Actions the real $ cap is
    the OpenRouter key's own `limit`/`limit_reset` (see docs #6); the ledger there is
    a same-run sanity check, not the enforcement boundary.

Env vars (documented in docs/AGENTS_WORKFORCE.md #6):
    AGENT_ENABLED            "1"/"true"/"yes" to allow real runs. Default: off.
    AGENT_RUNTIME            Must be exactly "github-actions" for a real (non-dry-run)
                             run to proceed at all — see is_github_actions_runtime().
                             Set by .github/workflows/agent-task.yml; never set this on
                             the production server.
    AGENT_USE_WORKTREE       "1"/"true" (default) uses a git worktree outside repo_dir;
                             "0"/"false" branches in place inside repo_dir (the mode
                             used on GitHub Actions' own ephemeral, single-use checkout).
    AGENT_DAILY_BUDGET_USD   Default 2.0.
    AGENT_MAX_CONCURRENT     Default 2.
    AGENT_LEDGER_PATH        Default /opt/roxira_platform_reports/agent_ledger.jsonl
    AGENT_LOCK_DIR           Default <ledger dir>/locks
    AGENT_WORKTREES_ROOT     Default /opt/roxira_platform_agent_worktrees
    AGENT_TASK_TIMEOUT_SECS  Default 900 (opencode run timeout)
    AGENT_OPENCODE_MODEL     Default: the `executor` role's primary model from
                             config/models.yaml (W12), OpenRouter-prefixed.
    GITHUB_AGENT_TOKEN       On GitHub Actions: the job's own built-in `GITHUB_TOKEN`
                             (contents/pull-requests/issues write, scoped to this repo,
                             expires when the job ends) — no PAT. Required for any
                             GitHub call. Never logged, never defaulted.
    GITHUB_REPO              Default Mahan-film/roxira-platform
    OPENROUTER_API_KEY       A dedicated, capped OpenRouter key (never the product's
                             main key). Required by `opencode run` itself and used (via
                             GET /api/v1/key) to measure spend before/after a task.

CLI:
    python3 agent_runner.py             # process one task, if any is eligible
    python3 agent_runner.py --dry-run   # everything up to the opencode call,
                                         # no GitHub token required, prints the plan
    python3 agent_runner.py --issue 42  # target one specific issue number
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
import shlex

_REPO_ROOT_FOR_PIPELINE = Path(__file__).resolve().parents[4]
if str(_REPO_ROOT_FOR_PIPELINE) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT_FOR_PIPELINE))

from src.factory_pipeline import provider_pool, self_heal  # noqa: E402
from src.factory_pipeline.task_caps import TaskCaps  # noqa: E402

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

DEFAULT_REPO = "Mahan-film/roxira-platform"
# Hardcoded fallback only: used if config/models.yaml can't be read (see
# _default_model() below). The real default comes from the `executor` role
# in config/models.yaml (docs/STRATEGY.md §3, W12).
_FALLBACK_MODEL = "openrouter/deepseek/deepseek-v4.1-flash"


def _default_model() -> str:
    """Primary `executor` model from config/models.yaml, OpenRouter-prefixed.

    Falls back to _FALLBACK_MODEL if the registry file is missing or malformed
    (e.g. a stripped-down checkout) rather than raising — agent_runner should
    still be able to run, just with a possibly-stale model id.
    """
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
        from output_apps.generated_modules.smartjudge import model_registry

        models = model_registry.role_models("executor")
        if not models:
            return _FALLBACK_MODEL
        model_id = models[0]
        return model_id if model_id.startswith("openrouter/") else f"openrouter/{model_id}"
    except Exception:
        return _FALLBACK_MODEL


DEFAULT_MODEL = _default_model()
DEFAULT_DAILY_BUDGET_USD = 2.0
DEFAULT_MAX_CONCURRENT = 2
DEFAULT_TASK_TIMEOUT_SECS = 900
DEFAULT_LEDGER_PATH = "/opt/roxira_platform_reports/agent_ledger.jsonl"
DEFAULT_WORKTREES_ROOT = "/opt/roxira_platform_agent_worktrees"
AGENT_LABEL = "agent"
DONE_LABEL = "agent-pr-open"

# Paths a cheap agent must never touch. Matched with fnmatch against the
# repo-relative, forward-slash path of every changed file.
DENYLIST_PATTERNS: tuple[str, ...] = (
    "docker-compose*.yml",
    "docker-compose*.yaml",
    ".github/*",
    ".github/**",
    "*nginx*.conf",
    "**/nginx*.conf",
    "*.service",
    "**/*.service",
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
)
# Substring checks on the lowercased path, for things a glob pattern names
# badly (auth/payment code can live anywhere in the tree).
DENYLIST_KEYWORDS: tuple[str, ...] = ("zibal", "/payment", "/auth", "_auth", "auth_", "systemd")


VALID_EXECUTORS = ("opencode", "claude")


@dataclass
class RunnerConfig:
    repo: str = DEFAULT_REPO
    model: str = DEFAULT_MODEL
    daily_budget_usd: float = DEFAULT_DAILY_BUDGET_USD
    max_concurrent: int = DEFAULT_MAX_CONCURRENT
    task_timeout_secs: int = DEFAULT_TASK_TIMEOUT_SECS
    ledger_path: Path = field(default_factory=lambda: Path(DEFAULT_LEDGER_PATH))
    lock_dir: Path | None = None
    worktrees_root: Path = field(default_factory=lambda: Path(DEFAULT_WORKTREES_ROOT))
    github_token: str = ""
    openrouter_key: str = ""
    use_worktree: bool = True
    executor: str = "opencode"
    keypool_url: str = provider_pool.DEFAULT_KEYPOOL_URL
    keypool_master_key: str = ""
    keypool_primary_group: str = provider_pool.DEFAULT_KEYPOOL_PRIMARY_GROUP
    keypool_fallback_group: str = provider_pool.DEFAULT_KEYPOOL_FALLBACK_GROUP
    keypool_probe_timeout_secs: float = provider_pool.DEFAULT_PROBE_TIMEOUT_SECS
    self_heal_max_rounds: int = self_heal.DEFAULT_MAX_HEAL_ROUNDS
    ci_command: str = self_heal.DEFAULT_CI_COMMAND
    max_task_usd: float = 0.50
    env_file: Path | None = None

    def __post_init__(self) -> None:
        if self.lock_dir is None:
            self.lock_dir = self.ledger_path.parent / "locks"
        if self.executor not in VALID_EXECUTORS:
            raise ValueError(f"unsupported AGENT_EXECUTOR: {self.executor!r} (expected {VALID_EXECUTORS})")
        self.self_heal_max_rounds = max(0, int(self.self_heal_max_rounds))

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> RunnerConfig:
        env = os.environ if env is None else env
        raw_executor = env.get("AGENT_EXECUTOR", "opencode").strip().lower() or "opencode"
        env_file_raw = env.get("AGENT_ENV_FILE", "").strip()
        return cls(
            repo=env.get("GITHUB_REPO", DEFAULT_REPO).strip(),
            model=env.get("AGENT_OPENCODE_MODEL", DEFAULT_MODEL).strip(),
            daily_budget_usd=_env_float(env, "AGENT_DAILY_BUDGET_USD", DEFAULT_DAILY_BUDGET_USD),
            max_concurrent=_env_int(env, "AGENT_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT),
            task_timeout_secs=_env_int(
                env, "AGENT_TASK_TIMEOUT_SECS", DEFAULT_TASK_TIMEOUT_SECS
            ),
            ledger_path=Path(env.get("AGENT_LEDGER_PATH", DEFAULT_LEDGER_PATH).strip()),
            lock_dir=Path(env["AGENT_LOCK_DIR"].strip()) if env.get("AGENT_LOCK_DIR") else None,
            worktrees_root=Path(
                env.get("AGENT_WORKTREES_ROOT", DEFAULT_WORKTREES_ROOT).strip()
            ),
            github_token=env.get("GITHUB_AGENT_TOKEN", "").strip(),
            openrouter_key=(
                env.get("OPENROUTER_API_KEY", "").strip()
                or env.get("OPENROUTER_API_KEY_AGENTS", "").strip()
            ),
            use_worktree=env.get("AGENT_USE_WORKTREE", "1").strip().lower()
            in {"1", "true", "yes", "on"},
            executor=raw_executor,
            keypool_url=env.get("AGENT_KEYPOOL_URL", provider_pool.DEFAULT_KEYPOOL_URL).strip()
            or provider_pool.DEFAULT_KEYPOOL_URL,
            keypool_master_key=env.get("KEYPOOL_MASTER_KEY", "").strip(),
            keypool_primary_group=env.get(
                "AGENT_KEYPOOL_GROUP", provider_pool.DEFAULT_KEYPOOL_PRIMARY_GROUP
            ).strip()
            or provider_pool.DEFAULT_KEYPOOL_PRIMARY_GROUP,
            keypool_fallback_group=env.get(
                "AGENT_KEYPOOL_FALLBACK_GROUP", provider_pool.DEFAULT_KEYPOOL_FALLBACK_GROUP
            ).strip(),
            keypool_probe_timeout_secs=_env_float(
                env, "AGENT_KEYPOOL_PROBE_TIMEOUT_SECS", provider_pool.DEFAULT_PROBE_TIMEOUT_SECS
            ),
            self_heal_max_rounds=_env_int(
                env, "AGENT_SELF_HEAL_ROUNDS", self_heal.DEFAULT_MAX_HEAL_ROUNDS
            ),
            ci_command=env.get("AGENT_CI_COMMAND", self_heal.DEFAULT_CI_COMMAND).strip()
            or self_heal.DEFAULT_CI_COMMAND,
            max_task_usd=_env_float(env, "AGENT_MAX_TASK_USD", 0.50),
            env_file=Path(env_file_raw) if env_file_raw else None,
        )


def _env_float(env: dict[str, str], key: str, default: float) -> float:
    try:
        return float(env[key])
    except (KeyError, ValueError):
        return default


def _env_int(env: dict[str, str], key: str, default: int) -> int:
    try:
        return int(env[key])
    except (KeyError, ValueError):
        return default


def is_enabled(env: dict[str, str] | None = None) -> bool:
    """Kill switch. Default OFF: an unset/empty/garbage value never enables runs."""
    env = os.environ if env is None else env
    return env.get("AGENT_ENABLED", "").strip().lower() in {"1", "true", "yes", "on"}


def is_github_actions_runtime(env: dict[str, str] | None = None) -> bool:
    """Host allowlist for real (non-dry-run) work.

    Agent tasks must only ever execute on a GitHub Actions ephemeral runner, never on
    the always-on production server — see the module docstring for why. This is a
    positive allowlist, not a denylist: it requires .github/workflows/agent-task.yml to
    have explicitly set AGENT_RUNTIME=github-actions, rather than trying to detect and
    block "is this the prod server", which is easy to get wrong in the other direction.
    The production server's .env must never set this variable.
    """
    env = os.environ if env is None else env
    return env.get("AGENT_RUNTIME", "").strip() == "github-actions"


def is_ci_box_runtime(
    env: dict[str, str] | None = None, *, use_worktree: bool | None = None
) -> bool:
    """Explicit opt-in runtime for the dedicated CI box (roxira-ci.local).

    Fail-closed: requires AGENT_RUNTIME=ci-box AND strict worktree isolation
    (AGENT_USE_WORKTREE=1 and cfg.use_worktree=True) so an agent never mutates
    a long-lived checkout in place.
    """
    env = os.environ if env is None else env
    if env.get("AGENT_RUNTIME", "").strip() != "ci-box":
        return False
    env_wt = env.get("AGENT_USE_WORKTREE", "").strip().lower() in {"1", "true", "yes", "on"}
    if use_worktree is False or not env_wt:
        return False
    return True


def resolve_runtime_gate(
    env: dict[str, str] | None = None, *, use_worktree: bool = True
) -> tuple[bool, str]:
    """Return `(allowed, runtime_or_refusal_status)`."""
    env = os.environ if env is None else env
    if is_github_actions_runtime(env):
        return True, "github-actions"
    if env.get("AGENT_RUNTIME", "").strip() == "ci-box":
        if is_ci_box_runtime(env, use_worktree=use_worktree):
            return True, "ci-box"
        return False, "refused-ci-box-requires-worktree"
    return False, "refused-not-actions"


# ---------------------------------------------------------------------------
# Slug / branch naming
# ---------------------------------------------------------------------------

_SLUG_STRIP_RE = re.compile(r"[^a-z0-9]+")


def slugify(text: str, max_len: int = 40) -> str:
    """Lowercase, ASCII, hyphenated slug for use in a git branch name.

    Non-ASCII (e.g. Persian issue titles) collapses to nothing gracefully
    rather than raising, so a Farsi-only title still yields a usable (if
    short) branch name instead of crashing the runner.
    """
    ascii_text = text.encode("ascii", "ignore").decode("ascii")
    slug = _SLUG_STRIP_RE.sub("-", ascii_text.lower()).strip("-")
    slug = slug[:max_len].strip("-")
    return slug or "task"


def branch_name(issue_number: int, title: str) -> str:
    return f"agent/{issue_number}-{slugify(title)}"


# ---------------------------------------------------------------------------
# Denylist
# ---------------------------------------------------------------------------


def denylist_violations(changed_files: list[str]) -> list[str]:
    """Return the subset of changed_files that must never be touched by an agent."""
    hits: list[str] = []
    for raw in changed_files:
        path = raw.strip().replace("\\", "/").lstrip("/")
        if not path:
            continue
        lower = path.lower()
        if any(kw in lower for kw in DENYLIST_KEYWORDS):
            hits.append(raw)
            continue
        matched = any(
            fnmatch.fnmatch(path, pat) or fnmatch.fnmatch(lower, pat) for pat in DENYLIST_PATTERNS
        )
        if matched:
            hits.append(raw)
    return hits


# ---------------------------------------------------------------------------
# Budget ledger (JSONL, outside the repo)
# ---------------------------------------------------------------------------


def _today_str() -> str:
    return datetime.now(UTC).date().isoformat()


def append_ledger(ledger_path: Path, record: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    row = {"ts": datetime.now(UTC).isoformat(), **record}
    with open(ledger_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def today_spend_usd(ledger_path: Path, today: str | None = None) -> float:
    """Sum cost_usd of every ledger row whose ts falls on `today` (UTC date, ISO)."""
    if not ledger_path.exists():
        return 0.0
    today = today or _today_str()
    total = 0.0
    with open(ledger_path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if str(rec.get("ts", ""))[:10] == today:
                total += float(rec.get("cost_usd") or 0.0)
    return round(total, 6)


def budget_remaining_usd(
    ledger_path: Path, daily_budget_usd: float, today: str | None = None
) -> float:
    return round(daily_budget_usd - today_spend_usd(ledger_path, today), 6)


def over_budget(ledger_path: Path, daily_budget_usd: float, today: str | None = None) -> bool:
    return today_spend_usd(ledger_path, today) >= daily_budget_usd


# ---------------------------------------------------------------------------
# Concurrency lock (one file per active task under lock_dir)
# ---------------------------------------------------------------------------

_STALE_LOCK_SECS = 3600 * 3  # a lock older than this is assumed to be from a crashed run


def _active_lock_files(lock_dir: Path, stale_after_secs: int = _STALE_LOCK_SECS) -> list[Path]:
    if not lock_dir.exists():
        return []
    now = time.time()
    active = []
    for p in lock_dir.glob("*.lock"):
        try:
            age = now - p.stat().st_mtime
        except OSError:
            continue
        if age > stale_after_secs:
            try:
                p.unlink()
            except OSError:
                pass
            continue
        active.append(p)
    return active


def acquire_lock(lock_dir: Path, issue_number: int, max_concurrent: int) -> Path | None:
    """Best-effort concurrency cap. Returns the lock path on success, else None.

    Uses O_CREAT|O_EXCL so two processes racing for the same issue can't both
    win, and refuses a new lock once `max_concurrent` others are already held.
    """
    lock_dir.mkdir(parents=True, exist_ok=True)
    active = _active_lock_files(lock_dir)
    lock_path = lock_dir / f"{issue_number}.lock"
    if lock_path in active:
        return None  # this issue is already being worked
    if len(active) >= max_concurrent:
        return None
    try:
        fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(fd, str(os.getpid()).encode())
        os.close(fd)
    except FileExistsError:
        return None
    return lock_path


def release_lock(lock_path: Path | None) -> None:
    if lock_path is None:
        return
    try:
        lock_path.unlink()
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Prompt
# ---------------------------------------------------------------------------


def build_prompt(issue: dict[str, Any], agents_md: str = "") -> str:
    title = issue.get("title", "").strip()
    number = issue.get("number")
    body = (issue.get("body") or "").strip()
    rules = [
        "You are a cheap, sandboxed coding agent working on one small GitHub issue.",
        f"Issue #{number}: {title}",
        "",
        "Rules, non-negotiable:",
        "- Make the smallest change that resolves the issue. Do not refactor unrelated code.",
        "- Never run `git push`, `git commit --amend -f`, or touch branch `main` directly.",
        "  Your worktree is already on an isolated branch; just leave your changes committed"
        " or uncommitted there, the wrapper handles commit/push.",
        "- Never edit: docker-compose*.yml, anything under .github/, nginx or systemd config,"
        " any .env* file, or any authentication/payment (Zibal) module. If the issue asks for"
        " that, stop and explain why in your final message instead of doing it.",
        "- Never hardcode a secret, API key, or password. Read secrets from the environment"
        " only, same as the rest of this repo (see CLAUDE.md).",
        "- Follow AGENTS.md for this repo's architecture and coding rules.",
        "- Add or update tests for behavior you change when the repo has a test suite for that"
        " area.",
    ]
    if agents_md:
        rules.append("")
        rules.append("--- AGENTS.md (repo engineering standard) ---")
        rules.append(agents_md.strip())
    if body:
        rules.append("")
        rules.append("--- Issue body ---")
        rules.append(body)
    return "\n".join(rules)


# ---------------------------------------------------------------------------
# Subprocess helpers (git, opencode, py_compile, ruff)
# ---------------------------------------------------------------------------


def run_cmd(
    args: list[str],
    cwd: str | Path | None = None,
    timeout: int | None = None,
    env: dict | None = None,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        args,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def create_worktree(
    worktrees_root: Path, repo_dir: Path, branch: str, base_ref: str = "origin/main"
) -> Path:
    worktrees_root.mkdir(parents=True, exist_ok=True)
    path = worktrees_root / branch.replace("/", "__")
    if path.exists():
        shutil.rmtree(path, ignore_errors=True)
    res = run_cmd(
        ["git", "worktree", "add", "-B", branch, str(path), base_ref], cwd=repo_dir, timeout=120
    )
    if res.returncode != 0:
        raise RuntimeError(f"git worktree add failed: {(res.stderr or "").strip()}")
    return path


def remove_worktree(repo_dir: Path, path: Path, branch: str) -> None:
    run_cmd(["git", "worktree", "remove", "--force", str(path)], cwd=repo_dir, timeout=60)
    if path.exists():
        shutil.rmtree(path, ignore_errors=True)
    run_cmd(["git", "branch", "-D", branch], cwd=repo_dir, timeout=30)


def create_branch_in_place(repo_dir: Path, branch: str, base_ref: str = "origin/main") -> Path:
    """Branch directly inside repo_dir instead of a separate worktree.

    Used on GitHub Actions (AGENT_USE_WORKTREE=false): the job's checkout is already a
    fresh, single-use clone that nothing else touches, so a worktree buys nothing there
    and just adds a step that can fail. Not used on a long-lived checkout (e.g. a
    developer's local repo or the production server) — that path keeps using
    create_worktree() so it never branches inside a checkout other processes rely on.
    """
    res = run_cmd(["git", "checkout", "-B", branch, base_ref], cwd=repo_dir, timeout=60)
    if res.returncode != 0:
        raise RuntimeError(f"git checkout -B failed: {(res.stderr or "").strip()}")
    return repo_dir


def changed_files(worktree_path: Path, base_ref: str = "origin/main") -> list[str]:
    res = run_cmd(["git", "status", "--porcelain"], cwd=worktree_path, timeout=30)
    files = []
    for line in (res.stdout or "").splitlines():
        line = line.rstrip("\n")
        if len(line) > 3:
            files.append(line[3:].strip())
    return files


def minimal_opencode_env(
    openrouter_key: str, base_env: dict[str, str] | None = None
) -> dict[str, str]:
    """Build an explicit, minimal environment for the opencode subprocess.

    Deliberately NOT os.environ.copy(): the wrapper process may hold GITHUB_AGENT_TOKEN,
    the GitHub Actions runner's own ACTIONS_*/RUNNER_* tokens, or (on the server) far
    worse. The agent should never be able to read any of that, whether through a model
    mistake or a prompt-injected issue body telling it to print its environment. Only
    PATH (needed to find any tool it shells out to) and HOME (needed by most CLIs for
    config/cache dirs) are carried over from the real environment; everything else,
    including OPENROUTER_API_KEY, is set explicitly here.
    """
    base_env = os.environ if base_env is None else base_env
    env = {"OPENROUTER_API_KEY": openrouter_key}
    for key in ("PATH", "HOME"):
        if base_env.get(key):
            env[key] = base_env[key]
    return env


def run_opencode(
    worktree_path: Path,
    prompt: str,
    model: str,
    timeout_secs: int,
    env: dict[str, str],
) -> subprocess.CompletedProcess:
    """Run OpenCode headless in the worktree.

    `opencode run [message] --agent build --model ... --format json`. `--agent build`
    pins the non-interactive `build` agent defined in opencode.json (explicit
    allow/deny permissions, no `ask` prompts) — CI has no terminal to answer an
    `ask`, so an unpinned run would hang until AGENT_TASK_TIMEOUT_SECS killed it.
    """
    args = [
        "opencode",
        "run",
        prompt,
        "--agent",
        "build",
        "--model",
        model,
        "--format",
        "json",
    ]
    return run_cmd(args, cwd=worktree_path, timeout=timeout_secs, env=env)


def run_quality_checks(worktree_path: Path, py_files: list[str]) -> tuple[bool, str]:
    """py_compile every changed .py file, then ruff if it's on PATH. Returns (ok, message)."""
    if not py_files:
        return True, "no Python files changed"
    messages: list[str] = []
    for f in py_files:
        res = run_cmd([sys.executable, "-m", "py_compile", f], cwd=worktree_path, timeout=60)
        if res.returncode != 0:
            return False, f"py_compile failed for {f}:\n{(res.stderr or "").strip()}"
    messages.append(f"py_compile OK ({len(py_files)} file(s))")

    if shutil.which("ruff"):
        res = run_cmd(["ruff", "check", *py_files], cwd=worktree_path, timeout=60)
        if res.returncode != 0:
            return False, f"ruff check failed:\n{(res.stdout or "").strip()}\n{(res.stderr or "").strip()}"
        messages.append("ruff check OK")
    else:
        messages.append("ruff not installed, skipped")
    return True, "; ".join(messages)


def minimal_executor_env(
    route: provider_pool.ModelRoute,
    secret_value: str,
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build an explicit, minimal environment scoped to ONE active route/key slot.

    Never copies GITHUB_AGENT_TOKEN or unrelated secrets into the coding agent process.
    """
    if route.provider == "openrouter":
        return minimal_opencode_env(secret_value, base_env=base_env)
    base_env = os.environ if base_env is None else base_env
    env: dict[str, str] = {}
    for key in ("PATH", "HOME"):
        if base_env.get(key):
            env[key] = base_env[key]
    primary_var = provider_pool.PROVIDER_PRIMARY_ENV.get(route.provider)
    if primary_var and secret_value:
        env[primary_var] = secret_value
    if route.provider == "pool" and secret_value:
        env["OPENAI_API_KEY"] = secret_value
        if route.base_url:
            env["OPENAI_BASE_URL"] = route.base_url
            env["KEYPOOL_BASE_URL"] = route.base_url
    elif route.base_url:
        env["OPENAI_BASE_URL"] = route.base_url
    return env


def run_claude(
    worktree_path: Path,
    prompt: str,
    model: str,
    timeout_secs: int,
    env: dict[str, str],
) -> subprocess.CompletedProcess:
    """Run Claude Code CLI (2.1.x) headless with structured JSON output."""
    args = [
        "claude",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--permission-mode",
        "acceptEdits",
    ]
    if model and not model.startswith(("pool/", "openrouter/")):
        args.extend(["--model", model])
    return run_cmd(args, cwd=worktree_path, timeout=timeout_secs, env=env)


def run_executor(
    executor: str,
    worktree_path: Path,
    prompt: str,
    model: str,
    timeout_secs: int,
    env: dict[str, str],
) -> subprocess.CompletedProcess:
    if executor == "claude":
        return run_claude(worktree_path, prompt, model, timeout_secs, env)
    return run_opencode(worktree_path, prompt, model, timeout_secs, env)


def run_local_ci(
    worktree_path: Path,
    ci_command: str = self_heal.DEFAULT_CI_COMMAND,
    timeout_secs: int = 300,
) -> tuple[bool, str]:
    """Run the configured local CI command (default: scripts/dev/local_ci.sh --affected)."""
    cmd = (ci_command or "").strip()
    if not cmd:
        return True, "local_ci disabled"
    if cmd == self_heal.DEFAULT_CI_COMMAND and not (worktree_path / "scripts/dev/local_ci.sh").is_file():
        return True, "local_ci skipped (script absent in worktree)"
    args = shlex.split(cmd)
    res = run_cmd(args, cwd=worktree_path, timeout=timeout_secs)
    if res.returncode == 0:
        return True, f"local_ci OK ({cmd})"
    output = (res.stdout + "\n" + res.stderr).strip()
    return False, f"local_ci failed (exit {res.returncode}):\n{output}"


# ---------------------------------------------------------------------------
# GitHub REST (stdlib urllib — no new dependency; `requests` is not declared
# anywhere in pyproject.toml/ci/requirements-test.txt for this repo)
# ---------------------------------------------------------------------------


class GitHubError(RuntimeError):
    pass


def _gh_request(
    method: str,
    url: str,
    token: str,
    payload: dict[str, Any] | None = None,
    timeout: int = 30,
) -> Any:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise GitHubError(f"GitHub API {method} {url} -> {exc.code}: {detail}") from None


def list_agent_issues(token: str, repo: str) -> list[dict[str, Any]]:
    url = f"https://api.github.com/repos/{repo}/issues?labels={AGENT_LABEL}&state=open&per_page=50"
    result = _gh_request("GET", url, token)
    # Exclude issues already claimed (an open PR exists) and pull requests
    # (the issues endpoint also returns PRs).
    eligible = []
    for issue in result:
        if "pull_request" in issue:
            continue
        labels = {lb.get("name") for lb in issue.get("labels", [])}
        if DONE_LABEL not in labels:
            eligible.append(issue)
    return eligible


def comment_on_issue(token: str, repo: str, number: int, body: str) -> None:
    url = f"https://api.github.com/repos/{repo}/issues/{number}/comments"
    _gh_request("POST", url, token, {"body": body})


def add_labels(token: str, repo: str, number: int, labels: list[str]) -> None:
    url = f"https://api.github.com/repos/{repo}/issues/{number}/labels"
    _gh_request("POST", url, token, {"labels": labels})


def create_pull_request(
    token: str, repo: str, title: str, head: str, base: str, body: str
) -> dict[str, Any]:
    url = f"https://api.github.com/repos/{repo}/pulls"
    payload = {"title": title, "head": head, "base": base, "body": body}
    return _gh_request("POST", url, token, payload)


def push_branch(worktree_path: Path, branch: str, token: str, repo: str) -> None:
    """Push over HTTPS using the token, never printing it. Raises with the token scrubbed.

    Refuses outright to push anything not on an `agent/` branch — belt-and-suspenders
    against a bug (or a compromised prompt) ever pointing this at `main`.
    """
    if not branch.startswith("agent/"):
        raise ValueError(f"refusing to push non-agent branch: {branch!r}")
    push_url = f"https://x-access-token:{token}@github.com/{repo}.git"
    res = run_cmd(
        ["git", "push", push_url, f"HEAD:refs/heads/{branch}"], cwd=worktree_path, timeout=120
    )
    if res.returncode != 0:
        raise RuntimeError(f"git push failed: {_scrub_token(res.stderr, token)}")


def _scrub_token(text: str, token: str) -> str:
    return text.replace(token, "***") if token else text


def openrouter_key_usage(api_key: str, timeout: int = 15) -> float | None:
    """GET /api/v1/key usage in USD. Returns None on any failure (spend tracking
    then falls back to 0.0 for that task rather than blocking the pipeline)."""
    req = urllib.request.Request("https://openrouter.ai/api/v1/key")
    req.add_header("Authorization", f"Bearer {api_key}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return float(data.get("data", {}).get("usage") or 0.0)
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------


def read_agents_md(repo_dir: Path) -> str:
    path = repo_dir / "AGENTS.md"
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


_MD_FENCE = chr(96) * 3


def _resolve_routes_for_run(
    cfg: RunnerConfig, repo_dir: Path, env_source: dict[str, str]
) -> tuple[list[provider_pool.ModelRoute], dict[str, Any]]:
    effective_env = dict(env_source)
    if cfg.openrouter_key and not effective_env.get("OPENROUTER_API_KEY"):
        effective_env["OPENROUTER_API_KEY"] = cfg.openrouter_key
    if cfg.keypool_master_key and not effective_env.get("KEYPOOL_MASTER_KEY"):
        effective_env["KEYPOOL_MASTER_KEY"] = cfg.keypool_master_key

    routes, diag = provider_pool.build_route_plan(
        repo_dir,
        effective_env,
        preferred_model=cfg.model,
        keypool_url=cfg.keypool_url,
        primary_group=cfg.keypool_primary_group,
        fallback_group=cfg.keypool_fallback_group,
        probe_timeout_secs=cfg.keypool_probe_timeout_secs,
    )
    if not routes:
        routes = [
            provider_pool.ModelRoute(
                provider="openrouter",
                model=cfg.model,
                key_slot="OPENROUTER_API_KEY",
            )
        ]
    return routes, diag


def _run_with_failover(
    *,
    cfg: RunnerConfig,
    routes: list[provider_pool.ModelRoute],
    env_source: dict[str, str],
    worktree_path: Path,
    prompt: str,
) -> tuple[subprocess.CompletedProcess, provider_pool.ModelRoute, dict[str, Any], float]:
    """Try routes in priority order; rotate immediately on 429/5xx/403/connection errors."""
    last_proc = subprocess.CompletedProcess(args=[], returncode=1, stdout="", stderr="no route executed")
    last_route = routes[0]
    last_usage: dict[str, Any] = {"tokens_in": 0, "tokens_out": 0, "cost_usd": None}
    last_elapsed = 0.0

    for idx, route in enumerate(routes):
        secret_val = env_source.get(route.key_slot, "")
        if not secret_val and route.provider == "openrouter":
            secret_val = cfg.openrouter_key
        if not secret_val and route.provider == "pool":
            secret_val = cfg.keypool_master_key
        env = minimal_executor_env(route, secret_val)

        spend_before = (
            openrouter_key_usage(secret_val)
            if route.provider == "openrouter" and secret_val
            else None
        )
        t0 = time.monotonic()
        raw_proc = run_executor(cfg.executor, worktree_path, prompt, route.model, cfg.task_timeout_secs, env)
        elapsed = time.monotonic() - t0
        proc = (
            raw_proc
            if raw_proc is not None
            else subprocess.CompletedProcess(args=[cfg.executor], returncode=0, stdout="", stderr="")
        )
        spend_after = (
            openrouter_key_usage(secret_val)
            if route.provider == "openrouter" and secret_val
            else None
        )

        usage = provider_pool.parse_executor_usage(proc.stdout or "")
        if spend_before is not None and spend_after is not None:
            delta = max(0.0, round(spend_after - spend_before, 6))
            if delta > 0.0 or usage["cost_usd"] is None:
                usage["cost_usd"] = delta

        last_proc, last_route, last_usage, last_elapsed = proc, route, usage, elapsed
        has_next = idx + 1 < len(routes)
        if proc.returncode == 0 or not has_next:
            break
        if not provider_pool.is_failover_error(proc.returncode, proc.stdout or "", proc.stderr or ""):
            break

    return last_proc, last_route, last_usage, last_elapsed


def process_one_issue(
    issue: dict[str, Any],
    cfg: RunnerConfig,
    repo_dir: Path,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Run the full worktree -> multi-model executor -> Self-Heal CI loop -> PR pipeline."""
    started = time.monotonic()
    number = issue["number"]
    title = issue.get("title", "")
    branch = branch_name(number, title)
    agents_md = read_agents_md(repo_dir)
    base_prompt = build_prompt(issue, agents_md)

    env_source = provider_pool.merged_env_source(os.environ, cfg.env_file)
    if cfg.openrouter_key and not env_source.get("OPENROUTER_API_KEY"):
        env_source["OPENROUTER_API_KEY"] = cfg.openrouter_key
    if cfg.keypool_master_key and not env_source.get("KEYPOOL_MASTER_KEY"):
        env_source["KEYPOOL_MASTER_KEY"] = cfg.keypool_master_key

    plan = {
        "issue": number,
        "title": title,
        "branch": branch,
        "model": cfg.model,
        "executor": cfg.executor,
        "prompt_preview": base_prompt[:400],
    }
    if dry_run:
        routes, diag = _resolve_routes_for_run(cfg, repo_dir, env_source)
        primary = routes[0]
        return {
            "status": "dry-run",
            "provider": primary.provider,
            "key_slot": primary.key_slot,
            "route_plan": [r.public_dict() for r in routes[:6]],
            "preflight": diag,
            **plan,
        }

    allowed, runtime_status = resolve_runtime_gate(os.environ, use_worktree=cfg.use_worktree)
    if not allowed:
        return {"status": runtime_status, **plan}

    lock_path = acquire_lock(cfg.lock_dir, number, cfg.max_concurrent)
    if lock_path is None:
        return {"status": "skipped", "reason": "concurrency limit or already running", **plan}

    routes, _diag = _resolve_routes_for_run(cfg, repo_dir, env_source)
    heal_state = self_heal.SelfHealState(
        max_heal_rounds=cfg.self_heal_max_rounds,
        caps=TaskCaps(
            max_wall_seconds=float(cfg.task_timeout_secs * max(1, cfg.self_heal_max_rounds + 1)),
            max_usd=cfg.max_task_usd,
            strike_limit=2,
        ),
    )

    worktree_path: Path | None = None
    created_worktree = False
    active_route = routes[0]
    ci_passed = False
    try:
        if cfg.use_worktree:
            worktree_path = create_worktree(cfg.worktrees_root, repo_dir, branch)
            created_worktree = True
        else:
            worktree_path = create_branch_in_place(repo_dir, branch)

        current_prompt = base_prompt
        check_msg = ""
        files: list[str] = []

        for heal_round in range(cfg.self_heal_max_rounds + 1):
            if heal_round > 0:
                heal_state.heal_rounds_used = heal_round

            _proc, active_route, usage, elapsed = _run_with_failover(
                cfg=cfg,
                routes=routes,
                env_source=env_source,
                worktree_path=worktree_path,
                prompt=current_prompt,
            )
            step_cost = provider_pool.estimate_cost_usd(
                active_route,
                usage["tokens_in"],
                usage["tokens_out"],
                usage["cost_usd"],
            )

            files = changed_files(worktree_path)
            if not files:
                heal_state.record_attempt(
                    heal_round=heal_round,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    tokens_in=usage["tokens_in"],
                    tokens_out=usage["tokens_out"],
                    cost_usd=step_cost,
                    duration_secs=elapsed,
                    outcome="no-changes",
                )
                no_changes_msg = "Agent run made no changes. Stopping without a PR."
                comment_on_issue(cfg.github_token, cfg.repo, number, no_changes_msg)
                append_ledger(
                    cfg.ledger_path,
                    {
                        "issue": number,
                        "cost_usd": heal_state.total_cost_usd,
                        "status": "no-changes",
                        "provider": active_route.provider,
                        "model": active_route.model,
                        "key_slot": active_route.key_slot,
                    },
                )
                return self_heal.build_structured_report(
                    status="no-changes",
                    issue=number,
                    title=title,
                    branch=branch,
                    runtime=runtime_status,
                    executor=cfg.executor,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    self_heal_rounds=heal_state.heal_rounds_used,
                    ci_passed=False,
                    cost_usd=heal_state.total_cost_usd,
                    cost_breakdown=heal_state.cost_breakdown(),
                    tokens_in=heal_state.total_tokens_in,
                    tokens_out=heal_state.total_tokens_out,
                    duration_secs=time.monotonic() - started,
                    extra={"prompt_preview": base_prompt[:400]},
                )

            violations = denylist_violations(files)
            if violations:
                heal_state.record_attempt(
                    heal_round=heal_round,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    tokens_in=usage["tokens_in"],
                    tokens_out=usage["tokens_out"],
                    cost_usd=step_cost,
                    duration_secs=elapsed,
                    outcome="denylist-blocked",
                )
                comment_on_issue(
                    cfg.github_token,
                    cfg.repo,
                    number,
                    "Agent run touched files on the denylist, so no PR was opened:\n"
                    + "\n".join(f"- `{f}`" for f in violations),
                )
                append_ledger(
                    cfg.ledger_path,
                    {
                        "issue": number,
                        "cost_usd": heal_state.total_cost_usd,
                        "status": "denylist-blocked",
                        "files": violations,
                        "provider": active_route.provider,
                        "model": active_route.model,
                    },
                )
                return self_heal.build_structured_report(
                    status="denylist-blocked",
                    issue=number,
                    title=title,
                    branch=branch,
                    runtime=runtime_status,
                    executor=cfg.executor,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    self_heal_rounds=heal_state.heal_rounds_used,
                    ci_passed=False,
                    cost_usd=heal_state.total_cost_usd,
                    cost_breakdown=heal_state.cost_breakdown(),
                    tokens_in=heal_state.total_tokens_in,
                    tokens_out=heal_state.total_tokens_out,
                    duration_secs=time.monotonic() - started,
                    extra={"violations": violations, "prompt_preview": base_prompt[:400]},
                )

            py_files = [f for f in files if f.endswith(".py")]
            ok, qc_msg = run_quality_checks(worktree_path, py_files)
            ci_ok = False
            ci_msg = ""
            if ok:
                ci_ok, ci_msg = run_local_ci(worktree_path, cfg.ci_command)
                check_msg = f"{qc_msg}; {ci_msg}"
            else:
                check_msg = qc_msg

            if ok and ci_ok:
                ci_passed = True
                heal_state.record_attempt(
                    heal_round=heal_round,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    tokens_in=usage["tokens_in"],
                    tokens_out=usage["tokens_out"],
                    cost_usd=step_cost,
                    duration_secs=elapsed,
                    outcome="ok",
                )
                break

            redacted_failure = provider_pool.redact_secrets(check_msg, env_source)
            should_continue, stop_reason = heal_state.record_attempt(
                heal_round=heal_round,
                provider=active_route.provider,
                model=active_route.model,
                key_slot=active_route.key_slot,
                tokens_in=usage["tokens_in"],
                tokens_out=usage["tokens_out"],
                cost_usd=step_cost,
                duration_secs=elapsed,
                outcome="checks-failed",
                failure_output=redacted_failure,
            )
            if not should_continue:
                comment_on_issue(
                    cfg.github_token,
                    cfg.repo,
                    number,
                    f"Agent run failed checks after {heal_state.heal_rounds_used} self-heal round(s) "
                    f"({stop_reason}), no PR opened:\n\n{_MD_FENCE}\n{redacted_failure}\n{_MD_FENCE}",
                )
                append_ledger(
                    cfg.ledger_path,
                    {
                        "issue": number,
                        "cost_usd": heal_state.total_cost_usd,
                        "status": "checks-failed",
                        "self_heal_rounds": heal_state.heal_rounds_used,
                        "stop_reason": stop_reason,
                        "provider": active_route.provider,
                        "model": active_route.model,
                    },
                )
                return self_heal.build_structured_report(
                    status="checks-failed",
                    issue=number,
                    title=title,
                    branch=branch,
                    runtime=runtime_status,
                    executor=cfg.executor,
                    provider=active_route.provider,
                    model=active_route.model,
                    key_slot=active_route.key_slot,
                    self_heal_rounds=heal_state.heal_rounds_used,
                    ci_passed=False,
                    cost_usd=heal_state.total_cost_usd,
                    cost_breakdown=heal_state.cost_breakdown(),
                    tokens_in=heal_state.total_tokens_in,
                    tokens_out=heal_state.total_tokens_out,
                    duration_secs=time.monotonic() - started,
                    extra={
                        "detail": redacted_failure,
                        "stop_reason": stop_reason,
                        "prompt_preview": base_prompt[:400],
                    },
                )

            current_prompt = self_heal.build_heal_prompt(
                base_prompt,
                heal_round=heal_round + 1,
                max_rounds=cfg.self_heal_max_rounds,
                failure_output=redacted_failure,
                changed_files=files,
            )

        run_cmd(["git", "add", "-A"], cwd=worktree_path, timeout=30)
        commit_res = run_cmd(
            ["git", "commit", "-m", f"agent: {title} (#{number})"], cwd=worktree_path, timeout=30
        )
        commit_output = commit_res.stdout + commit_res.stderr
        if commit_res.returncode != 0 and "nothing to commit" not in commit_output:
            raise RuntimeError(f"git commit failed: {commit_res.stderr.strip()}")

        push_branch(worktree_path, branch, cfg.github_token, cfg.repo)
        pr_body = (
            f"Resolves #{number}.\n\n{check_msg}\n\n"
            f"- Executor: `{cfg.executor}` | Provider: `{active_route.provider}` (`{active_route.key_slot}`)\n"
            f"- Model: `{active_route.model}` | Self-heal rounds: `{heal_state.heal_rounds_used}` | Cost: `${heal_state.total_cost_usd:.4f}`\n\n"
            "---\nOpened automatically by agent_runner.py (Factory v2). Never auto-merged; review required."
        )
        pr = create_pull_request(
            cfg.github_token,
            cfg.repo,
            title=f"agent: {title} (#{number})",
            head=branch,
            base="main",
            body=pr_body,
        )
        pr_url = pr.get("html_url", "")
        comment_on_issue(cfg.github_token, cfg.repo, number, f"Opened {pr_url}")
        add_labels(cfg.github_token, cfg.repo, number, [DONE_LABEL])
        append_ledger(
            cfg.ledger_path,
            {
                "issue": number,
                "cost_usd": heal_state.total_cost_usd,
                "status": "pr-opened",
                "pr_url": pr_url,
                "provider": active_route.provider,
                "model": active_route.model,
                "key_slot": active_route.key_slot,
                "self_heal_rounds": heal_state.heal_rounds_used,
            },
        )
        return self_heal.build_structured_report(
            status="pr-opened",
            issue=number,
            title=title,
            branch=branch,
            runtime=runtime_status,
            executor=cfg.executor,
            provider=active_route.provider,
            model=active_route.model,
            key_slot=active_route.key_slot,
            self_heal_rounds=heal_state.heal_rounds_used,
            ci_passed=ci_passed,
            cost_usd=heal_state.total_cost_usd,
            cost_breakdown=heal_state.cost_breakdown(),
            tokens_in=heal_state.total_tokens_in,
            tokens_out=heal_state.total_tokens_out,
            duration_secs=time.monotonic() - started,
            extra={"pr_url": pr_url, "prompt_preview": base_prompt[:400]},
        )
    finally:
        if created_worktree and worktree_path is not None:
            remove_worktree(repo_dir, worktree_path, branch)
        release_lock(lock_path)


def run_preflight(cfg: RunnerConfig, repo_dir: Path) -> dict[str, Any]:
    """Read-only diagnostics: KeyPool status, active env slot names (zero values), route plan."""
    env_source = provider_pool.merged_env_source(os.environ, cfg.env_file)
    routes, diag = _resolve_routes_for_run(cfg, repo_dir, env_source)
    return {
        "status": "preflight-ok" if routes else "preflight-empty",
        "executor": cfg.executor,
        "opencode_bin": shutil.which("opencode") or "",
        "claude_bin": shutil.which("claude") or "",
        "runtime_env": os.environ.get("AGENT_RUNTIME", ""),
        "use_worktree": cfg.use_worktree,
        "self_heal_max_rounds": cfg.self_heal_max_rounds,
        "ci_command": cfg.ci_command,
        "preflight": diag,
        "route_preview": [r.public_dict() for r in routes[:8]],
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Factory v2 autonomous agent task runner")
    ap.add_argument(
        "--dry-run", action="store_true", help="plan only, no GitHub token required, no push"
    )
    ap.add_argument(
        "--preflight", action="store_true", help="read-only check of KeyPool, active key slots, and route plan"
    )
    ap.add_argument("--issue", type=int, default=None, help="target one specific issue number")
    ap.add_argument("--repo-dir", type=Path, default=Path(__file__).resolve().parents[4])
    ap.add_argument("--executor", choices=VALID_EXECUTORS, default=None)
    ap.add_argument("--max-heal-rounds", type=int, default=None)
    ap.add_argument("--ci-command", default=None)
    ap.add_argument("--env-file", type=Path, default=None)
    ap.add_argument("--output-json", type=Path, default=None)
    args = ap.parse_args(argv)

    cfg = RunnerConfig.from_env()
    if args.executor:
        cfg.executor = args.executor
    if args.max_heal_rounds is not None:
        cfg.self_heal_max_rounds = max(0, args.max_heal_rounds)
    if args.ci_command is not None:
        cfg.ci_command = args.ci_command
    if args.env_file is not None:
        cfg.env_file = args.env_file

    if args.preflight:
        report = run_preflight(cfg, args.repo_dir)
        out = json.dumps(report, indent=2)
        if args.output_json:
            args.output_json.write_text(out + "\n", encoding="utf-8")
        print(out)
        return 0

    if not args.dry_run and not is_enabled():
        print(
            "AGENT_ENABLED is off; refusing to run (set AGENT_ENABLED=1 to enable). See --dry-run."
        )
        return 0

    allowed, runtime_status = resolve_runtime_gate(os.environ, use_worktree=cfg.use_worktree)
    if not args.dry_run and not allowed:
        if runtime_status == "refused-ci-box-requires-worktree":
            print(
                "AGENT_RUNTIME=ci-box requires AGENT_USE_WORKTREE=1 (fail-closed); refusing to run."
            )
        else:
            print(
                "AGENT_RUNTIME must be 'github-actions' or 'ci-box' (with AGENT_USE_WORKTREE=1); "
                "refusing to run for real. Use --dry-run to preview."
            )
        return 0

    if not args.dry_run and over_budget(cfg.ledger_path, cfg.daily_budget_usd):
        print(
            f"Daily agent budget exhausted: spent "
            f"{today_spend_usd(cfg.ledger_path):.2f} of {cfg.daily_budget_usd:.2f} USD today."
        )
        return 0

    if not args.dry_run and not cfg.github_token:
        print("GITHUB_AGENT_TOKEN is not set; cannot list or act on issues.")
        return 1

    if args.dry_run and not cfg.github_token:
        if args.issue is None:
            print("Dry run with no GITHUB_AGENT_TOKEN: pass --issue N to preview a specific issue.")
            print(json.dumps({"status": "dry-run", "config": _cfg_summary(cfg)}, indent=2))
            return 0
        issue = {"number": args.issue, "title": f"(unknown title, issue #{args.issue})", "body": ""}
        result = process_one_issue(issue, cfg, args.repo_dir, dry_run=True)
        out = json.dumps(result, indent=2)
        if args.output_json:
            args.output_json.write_text(out + "\n", encoding="utf-8")
        print(out)
        return 0

    issues = list_agent_issues(cfg.github_token, cfg.repo)
    if args.issue is not None:
        issues = [i for i in issues if i["number"] == args.issue]
    if not issues:
        print("No eligible open issues labelled 'agent'.")
        return 0

    result = process_one_issue(issues[0], cfg, args.repo_dir, dry_run=args.dry_run)
    out = json.dumps(result, indent=2, default=str)
    if args.output_json:
        args.output_json.write_text(out + "\n", encoding="utf-8")
    print(out)
    ok_statuses = {
        "pr-opened",
        "dry-run",
        "no-changes",
        "skipped",
        "refused-not-actions",
        "refused-ci-box-requires-worktree",
    }
    return 0 if result.get("status") in ok_statuses else 1


def _cfg_summary(cfg: RunnerConfig) -> dict[str, Any]:
    return {
        "repo": cfg.repo,
        "model": cfg.model,
        "executor": cfg.executor,
        "daily_budget_usd": cfg.daily_budget_usd,
        "max_concurrent": cfg.max_concurrent,
        "self_heal_max_rounds": cfg.self_heal_max_rounds,
        "ci_command": cfg.ci_command,
        "ledger_path": str(cfg.ledger_path),
        "worktrees_root": str(cfg.worktrees_root),
        "has_github_token": bool(cfg.github_token),
        "has_openrouter_key": bool(cfg.openrouter_key),
        "has_keypool_master_key": bool(cfg.keypool_master_key),
    }


if __name__ == "__main__":
    raise SystemExit(main())
