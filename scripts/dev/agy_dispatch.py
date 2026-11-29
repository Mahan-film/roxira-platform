#!/usr/bin/env python3
"""Run Antigravity lanes headless (agy -p) from the main hub. Stdlib only.

Lane prompts come from docs/owner/ANTIGRAVITY_8_CHATS_FA.md. Each run gets a fresh
detached worktree of origin/main. See docs/hub/AGY_DISPATCH.md.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

PACK_REL = "docs/owner/ANTIGRAVITY_8_CHATS_FA.md"
ALL_LANES = ["P1"] + [f"L{i}" for i in range(1, 13)]
# Pack table: chat 1 = P1 (alone, first); chats 2-8 run in parallel afterwards.
ROUND_FIRST = "P1"
ROUND_PARALLEL = ["L5", "L1", "L7", "L9", "L10", "L11", "L8"]
HIGH = "gemini-4-hydrogen-high"  # model-ok: Antigravity agy CLI id, not a product model
FLASH = "gemini-3.8-flash-high"  # model-ok: Antigravity agy CLI id, not a product model
MODEL_MAP = {
    **{k: HIGH for k in ("P1", "L1", "L2", "L3", "L4", "L5", "L8")},
    **{k: FLASH for k in ("L6", "L7", "L9", "L10", "L11", "L12")},
}
MARKERS = ("ROUND DONE", "QUEUE EMPTY", "BLOCKED")
OLD_START = "START: cd ~/Developer/roxira-platform && git checkout main && git pull."
NEW_START = (
    "START: you are already in a fresh worktree of the repo at the current directory "
    "(detached at origin/main). Run git fetch origin first; do not cd to "
    "~/Developer/roxira-platform and do not check out main there. Create every PR branch "
    "from origin/main in this worktree (or in a new worktree the skill makes)."
)
HEADLESS_PARAGRAPH = (
    "HEADLESS RUN: you were started by the main hub through agy -p (owner-approved). "
    "Nobody can answer questions: decide within the rules. Finish with your REPORT on "
    "issue 592 and then exactly ROUND DONE or QUEUE EMPTY."
)
MAX_PARALLEL = 8
_git_lock = threading.Lock()


class DispatchError(Exception):
    pass


# ---------- paths ----------
def state_dir() -> Path:
    return Path.home() / ".roxira-agy"


def log_dir() -> Path:
    return Path.home() / "Library" / "Logs" / "roxira-agy"


def kill_file() -> Path:
    return state_dir() / "KILL"


def summary_file() -> Path:
    return log_dir() / "summary.tsv"


def utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%m%d%H%M")


def worktree_root() -> Path:
    env = os.environ.get("ROXIRA_WT_ROOT")
    if env:
        return Path(env)
    ssd = Path("/Volumes/ssd/roxira-work/wt")
    if ssd.is_dir():
        return ssd
    return Path.home() / "Developer" / "rx-wt"


def worktree_path(lane: str, stamp: str) -> Path:
    return worktree_root() / f"agy-{lane}-{stamp}"


def repo_root(start: Path | None = None) -> Path:
    cwd = str(start or Path(__file__).resolve().parent)
    out = subprocess.run(
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd=cwd, capture_output=True, text=True, check=True,
    ).stdout.strip()
    return Path(out).parent


# ---------- prompts ----------
def extract_blocks(text: str) -> dict[str, str]:
    """Return {lane: block text} for ```text blocks whose first line is 'LANE = <ID>.'"""
    blocks: dict[str, str] = {}
    for m in re.finditer(r"^```text\n(.*?)^```", text, re.S | re.M):
        body = m.group(1).rstrip("\n")
        first = re.match(r"LANE = (P1|L\d+)\.", body)
        if first:
            blocks[first.group(1)] = body
    return blocks


def build_prompt(block: str) -> str:
    if OLD_START not in block:
        raise DispatchError("START line not found in lane block")
    return block.replace(OLD_START, NEW_START, 1) + "\n\n" + HEADLESS_PARAGRAPH + "\n"


def pack_text(root: Path) -> str:
    """The pack from $ROXIRA_AGY_PACK, else origin/main (the main checkout may be dirty), else the working tree."""
    override = os.environ.get("ROXIRA_AGY_PACK", "").strip()
    if override:
        return Path(override).read_text(encoding="utf-8")
    shown = subprocess.run(
        ["git", "show", f"origin/main:{PACK_REL}"], cwd=str(root), capture_output=True, text=True
    )
    if shown.returncode == 0 and shown.stdout:
        return shown.stdout
    return (root / PACK_REL).read_text(encoding="utf-8")


def load_prompt(lane: str, root: Path) -> str:
    blocks = extract_blocks(pack_text(root))
    if lane not in blocks:
        raise DispatchError(f"no prompt block for lane {lane}")
    return build_prompt(blocks[lane])


def model_for(lane: str, override: str | None = None) -> str:
    if override:
        return override
    if lane not in MODEL_MAP:
        raise DispatchError(f"unknown lane {lane}")
    return MODEL_MAP[lane]


# ---------- kill switch and locks ----------
def kill_active() -> bool:
    return kill_file().exists()


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _read_pid(p: Path) -> int | None:
    try:
        return int(p.read_text().strip())
    except (OSError, ValueError):
        return None


def acquire_lock(lane: str) -> bool:
    """True if we now hold the lane lock; False if a live run holds it."""
    state_dir().mkdir(parents=True, exist_ok=True)
    lock = state_dir() / f"{lane}.lock"
    for _ in range(2):
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pid = _read_pid(lock)
            if pid is not None and _pid_alive(pid):
                return False
            lock.unlink(missing_ok=True)  # stale
            continue
        with os.fdopen(fd, "w") as f:
            f.write(str(os.getpid()))
        return True
    return False


def release_lock(lane: str) -> None:
    lock = state_dir() / f"{lane}.lock"
    if _read_pid(lock) == os.getpid():
        lock.unlink(missing_ok=True)


def live_locks() -> list[tuple[str, int]]:
    out = []
    for p in sorted(state_dir().glob("*.lock")):
        pid = _read_pid(p)
        if pid is not None and _pid_alive(pid):
            out.append((p.stem, pid))
    return out


# ---------- results ----------
def find_marker(response: str) -> str:
    """Marker that appears last in the response, else 'none'."""
    best, pos = "none", -1
    for m in MARKERS:
        i = response.rfind(m)
        if i > pos:
            best, pos = m, i
    return best


def parse_result(stdout: str) -> dict:
    """Parse agy's single JSON object into a flat summary dict."""
    obj = None
    s = stdout.strip()
    try:
        obj = json.loads(s)
    except ValueError:
        for line in reversed(s.splitlines()):
            line = line.strip()
            if line.startswith("{"):
                try:
                    obj = json.loads(line)
                    break
                except ValueError:
                    continue
    if not isinstance(obj, dict):
        return {"status": "NO_JSON", "duration": "", "turns": "", "tokens": "", "marker": "none"}
    usage = obj.get("usage") if isinstance(obj.get("usage"), dict) else {}
    return {
        "status": str(obj.get("status", "UNKNOWN")),
        "duration": obj.get("duration_seconds", ""),
        "turns": obj.get("num_turns", ""),
        "tokens": usage.get("total_tokens", ""),
        "marker": find_marker(str(obj.get("response", ""))),
    }


def summary_row(lane: str, model: str, res: dict, ts: str | None = None) -> str:
    ts = ts or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cols = [ts, lane, model, res["status"], res["duration"], res["turns"], res["tokens"], res["marker"]]
    return "\t".join(str(c) for c in cols)


def append_summary(row: str) -> None:
    log_dir().mkdir(parents=True, exist_ok=True)
    with open(summary_file(), "a", encoding="utf-8") as f:
        f.write(row + "\n")


# ---------- worktrees ----------
def _git(wt: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(wt), *args], capture_output=True, text=True)


def cleanup_decision(wt: Path) -> tuple[bool, str]:
    """(removable, reason). Removable only if clean and nothing unpushed."""
    st = _git(wt, "status", "--porcelain")
    if st.returncode != 0:
        return False, "git status failed"
    if st.stdout.strip():
        return False, "uncommitted changes"
    ahead = _git(wt, "rev-list", "HEAD", "--not", "--remotes")
    if ahead.returncode != 0:
        return False, "git rev-list failed"
    if ahead.stdout.strip():
        return False, "unpushed commits"
    return True, "clean"


def create_worktree(root: Path, wt: Path) -> None:
    wt.parent.mkdir(parents=True, exist_ok=True)
    with _git_lock:
        f = subprocess.run(["git", "-C", str(root), "fetch", "origin", "main"], capture_output=True, text=True)
        if f.returncode != 0:
            raise DispatchError("git fetch origin main failed")
        a = subprocess.run(
            ["git", "-C", str(root), "worktree", "add", "--detach", str(wt), "origin/main"],
            capture_output=True, text=True,
        )
        if a.returncode != 0:
            raise DispatchError("git worktree add failed: " + a.stderr.strip()[:200])


def remove_worktree(root: Path, wt: Path) -> None:
    with _git_lock:
        subprocess.run(["git", "-C", str(root), "worktree", "remove", str(wt)], capture_output=True, text=True)


# ---------- run ----------
def agy_bin() -> str:
    return os.environ.get("AGY_BIN") or shutil.which("agy") or "agy"


def agy_command(prompt: str, model: str, timeout_min: int, log_file: Path) -> list[str]:
    return [
        agy_bin(), "-p", prompt, "--model", model, "--mode", "auto",
        "--dangerously-skip-permissions", "--output-format", "json",
        "--print-timeout", f"{timeout_min * 60}s", "--log-file", str(log_file),
    ]


QUOTA_SIGNS = ("credits balance is too low", "RESOURCE_EXHAUSTED", "No capacity available")
OC_STRONG = "pool/agent-strong-free"  # model-ok: OpenCode key-pool route, not a product model
OC_LIGHT = "pool/agent-light-free"  # model-ok: OpenCode key-pool route, not a product model


def opencode_bin() -> str:
    return (os.environ.get("OPENCODE_BIN") or shutil.which("opencode")
            or str(Path.home() / ".opencode" / "bin" / "opencode"))


def oc_model_for(lane: str) -> str:
    return OC_STRONG if model_for(lane) == HIGH else OC_LIGHT


def gateway_env() -> dict:
    """Process env plus KEY=VALUE lines from the key-pool gateway env file (values never printed)."""
    env = dict(os.environ)
    f = Path(os.environ.get("ROXIRA_GATEWAY_ENV", str(Path.home() / "Secrets" / "roxira" / "llm-gateway.env")))
    if f.exists():
        for line in f.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def quota_hit(err: str) -> bool:
    return any(sig in (err or "") for sig in QUOTA_SIGNS)


def opencode_result(out: str, rc: int) -> dict:
    return {"status": "SUCCESS" if rc == 0 else f"EXIT_{rc}", "duration": "", "turns": "",
            "tokens": "", "marker": find_marker(out or "")}


def run_opencode(prompt: str, model: str, wt: Path, timeout_min: int) -> tuple[str, str, int]:
    cmd = [opencode_bin(), "run", "-m", model, prompt]
    try:
        env = gateway_env()
        env["PWD"] = str(wt)  # tools that trust $PWD over getcwd() must see the lane worktree
        p = subprocess.run(cmd, cwd=wt, capture_output=True, text=True, env=env,
                           timeout=timeout_min * 60 + 120)
        return p.stdout, p.stderr, p.returncode
    except subprocess.TimeoutExpired as e:
        out = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        return out, "hard timeout", -1


def run_lane(lane: str, args, root: Path, stamp: str) -> str | None:
    """Run one lane. Returns the summary row, or None if skipped."""
    if kill_active():
        print(f"{lane}: kill switch present, skipped")
        return None
    if not acquire_lock(lane):
        print(f"{lane}: another run holds the lock, skipped")
        return None
    wt = worktree_path(lane, stamp)
    model = model_for(lane, args.model)
    try:
        prompt = load_prompt(lane, root)
        log_dir().mkdir(parents=True, exist_ok=True)
        base = log_dir() / f"{lane}-{stamp}"
        base.with_suffix(".prompt.txt").write_text(prompt, encoding="utf-8")
        create_worktree(root, wt)
        engine = getattr(args, "engine", "agy")
        res = None
        if engine in ("agy", "auto"):
            cmd = agy_command(prompt, model, args.timeout_min, base.with_suffix(".agy.log"))
            try:
                p = subprocess.run(
                    cmd, cwd=wt, capture_output=True, text=True,
                    env={**os.environ, "PWD": str(wt)},
                    timeout=args.timeout_min * 60 + 120,
                )
                out, err, rc = p.stdout, p.stderr, p.returncode
            except subprocess.TimeoutExpired as e:
                out = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
                err, rc = "hard timeout", -1
            base.with_suffix(".json").write_text(out, encoding="utf-8")
            base.with_suffix(".err").write_text(err or "", encoding="utf-8")
            res = parse_result(out)
            if res["status"] == "NO_JSON" and rc != 0:
                res["status"] = f"EXIT_{rc}"
            if engine == "auto" and quota_hit(err) and res["marker"] == "none":
                print(f"{lane}: Antigravity quota hit, falling back to OpenCode (key pool)")
                res = None
        if res is None:
            model = oc_model_for(lane)
            out, err, rc = run_opencode(prompt, model, wt, args.timeout_min)
            base.with_suffix(".opencode.txt").write_text(out, encoding="utf-8")
            base.with_suffix(".opencode.err").write_text(err or "", encoding="utf-8")
            res = opencode_result(out, rc)
        row = summary_row(lane, model, res)
        append_summary(row)
        print(row)
        ok, why = cleanup_decision(wt)
        if ok:
            remove_worktree(root, wt)
            print(f"{lane}: worktree removed")
        else:
            print(f"{lane}: worktree kept at {wt} ({why})")
        return row
    except DispatchError as e:
        print(f"{lane}: error: {e}")
        return None
    finally:
        release_lock(lane)


def dry_run(lanes: list[str], args, root: Path, stamp: str) -> None:
    for lane in lanes:
        prompt = load_prompt(lane, root)
        print(f"== {lane}")
        print(f"worktree: {worktree_path(lane, stamp)}")
        print(f"model: {model_for(lane, args.model)}")
        print(f"prompt chars: {len(prompt)}")
        print("first 300: " + prompt[:300].replace("\n", "\\n"))
        print("last 300: " + prompt[-300:].replace("\n", "\\n"))


def show_status() -> None:
    f = summary_file()
    rows = f.read_text(encoding="utf-8").splitlines()[-20:] if f.exists() else []
    print("ts\tlane\tmodel\tstatus\tduration\tturns\ttokens\tmarker")
    for r in rows:
        print(r)
    locks = live_locks()
    print("live locks: " + (", ".join(f"{n} (pid {p})" for n, p in locks) if locks else "none"))
    print("kill switch: " + ("ACTIVE" if kill_active() else "off"))


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Run Antigravity lanes headless.")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--lanes", help="comma-separated lane ids, e.g. L5,L2")
    g.add_argument("--round", action="store_true", help="P1 alone, then the 7 lanes of chats 2-8")
    g.add_argument("--status", action="store_true")
    ap.add_argument("--model", help="override the model for every lane")
    ap.add_argument("--parallel", type=int, default=8)
    ap.add_argument("--timeout-min", type=int, default=150)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--engine", choices=("agy", "opencode", "auto"), default="auto",
                    help="auto = agy, then OpenCode on the key pool when the Antigravity quota is exhausted")
    return ap.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    if args.status:
        show_status()
        return 0
    if not args.lanes and not args.round:
        print("give --lanes, --round or --status", file=sys.stderr)
        return 2
    args.parallel = max(1, min(args.parallel, MAX_PARALLEL))
    if kill_active():
        print(f"kill switch present ({kill_file()}), refusing to start", file=sys.stderr)
        return 3
    if args.round:
        phases = [[ROUND_FIRST], list(ROUND_PARALLEL)]
    else:
        lanes = [x.strip() for x in args.lanes.split(",") if x.strip()]
        bad = [x for x in lanes if x not in ALL_LANES]
        if bad or not lanes:
            print(f"unknown lanes: {bad}", file=sys.stderr)
            return 2
        phases = [list(dict.fromkeys(lanes))]
    root = repo_root()
    stamp = utc_stamp()
    if args.dry_run:
        dry_run([lane for ph in phases for lane in ph], args, root, stamp)
        return 0
    for ph in phases:
        if kill_active():
            print("kill switch present, stopping before next phase")
            break
        with ThreadPoolExecutor(max_workers=min(args.parallel, len(ph))) as ex:
            list(ex.map(lambda ln: run_lane(ln, args, root, stamp), ph))
    return 0


if __name__ == "__main__":
    sys.exit(main())
