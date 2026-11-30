"""End-to-end test of relay_publish.sh supersede/skip behaviour with local git repos and a stub gh.

Run ONLY this file:
  python3 -m pytest scripts/legal/tests/test_relay_supersede_e2e.py -q
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "relay_publish.sh"
GIT = shutil.which("git")
BASH = shutil.which("bash")
PY = shutil.which("python3")
pytestmark = pytest.mark.skipif(not (GIT and BASH and PY), reason="needs git, bash, python3")

STAGED = "data/legal/staged/iran_relay_2026-10-15.jsonl"
OTHER = "data/legal/staged/law_watch_2026-10-15.jsonl"


def _git(*args, cwd=None):
    return subprocess.run([GIT, *args], cwd=cwd, check=True, capture_output=True, text=True)


def _setup(tmp_path):
    origin = tmp_path / "origin.git"
    _git("init", "--bare", str(origin))
    _git("symbolic-ref", "HEAD", "refs/heads/main", cwd=origin)
    work = tmp_path / "work"
    work.mkdir()
    _git("init", str(work))
    _git("symbolic-ref", "HEAD", "refs/heads/main", cwd=work)
    _git("remote", "add", "origin", str(origin), cwd=work)
    _git("config", "user.email", "relay@test", cwd=work)
    _git("config", "user.name", "relay test", cwd=work)
    (work / "README.md").write_text("seed\n", encoding="utf-8")
    _git("add", "-A", cwd=work)
    _git("commit", "-m", "seed", cwd=work)
    _git("push", "-u", "origin", "main", cwd=work)
    checkout = tmp_path / "checkout"
    _git("clone", str(origin), str(checkout))
    _git("config", "user.email", "relay@test", cwd=checkout)
    _git("config", "user.name", "relay test", cwd=checkout)
    return origin, checkout


def _stage(checkout, rel, data):
    p = checkout / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)


def _run(checkout, tmp_path, list_json):
    """Stub gh: `pr list` prints list_json, `pr create` prints a PR URL, every call is logged."""
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    calls = tmp_path / "gh-calls.txt"
    listing = tmp_path / "list.json"
    listing.write_text(list_json, encoding="utf-8")
    gh = bindir / "gh"
    gh.write_text(
        "#!/bin/sh\n"
        f"printf '%s\\n' \"$*\" >> '{calls}'\n"
        'case "$1 $2" in\n'
        f"  'pr list') cat '{listing}' ;;\n"
        "  'pr create') echo 'https://github.com/o/r/pull/9' ;;\n"
        "esac\n"
        "exit 0\n",
        encoding="utf-8",
    )
    gh.chmod(0o755)
    env = dict(os.environ, PATH=f"{bindir}{os.pathsep}{os.environ['PATH']}")
    proc = subprocess.run([BASH, str(SCRIPT), str(checkout)], env=env, capture_output=True, text=True)
    return proc, calls


def _extra_branches(origin):
    out = _git("for-each-ref", "--format=%(refname:short)", "refs/heads", cwd=origin).stdout.split()
    return sorted(b for b in out if b != "main")


def test_older_contained_relay_pr_is_closed_after_new_pr(tmp_path):
    _origin, checkout = _setup(tmp_path)
    _stage(checkout, STAGED, b"one\n")
    _stage(checkout, OTHER, b"two\n")
    prs = [
        {"number": 5, "headRefName": "relay/old", "files": [{"path": STAGED}]},
        {"number": 6, "headRefName": "relay/code", "files": [{"path": "scripts/x.py"}]},
    ]

    proc, calls = _run(checkout, tmp_path, json.dumps(prs))

    assert proc.returncode == 0, proc.stderr
    text = calls.read_text(encoding="utf-8")
    assert "pr close 5 --comment Superseded by #9 (relay_publish.sh)." in text
    assert "pr close 6" not in text


def test_batch_identical_to_newest_open_relay_pr_opens_nothing(tmp_path):
    origin, checkout = _setup(tmp_path)
    _stage(checkout, STAGED, b"one\n")
    proc, _calls = _run(checkout, tmp_path, "[]")  # first run publishes
    assert proc.returncode == 0, proc.stderr
    (branch,) = _extra_branches(origin)
    prs = [{"number": 9, "headRefName": branch, "files": [{"path": STAGED}]}]

    proc, calls = _run(checkout, tmp_path, json.dumps(prs))

    assert proc.returncode == 0, proc.stderr
    assert "no new relay data" in proc.stdout
    assert calls.read_text(encoding="utf-8").count("pr create") == 1  # only the first run
    assert _extra_branches(origin) == [branch]
