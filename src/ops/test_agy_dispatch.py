"""Tests for scripts/dev/agy_dispatch.py. Fake agy and temp git repo; no network."""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/dev/agy_dispatch.py"
PACK = ROOT / "docs/owner/ANTIGRAVITY_8_CHATS_FA.md"


@pytest.fixture()
def d(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir()
    monkeypatch.setenv("ROXIRA_WT_ROOT", str(tmp_path / "wt"))
    spec = importlib.util.spec_from_file_location("agy_dispatch_under_test", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def git(cwd, *a):
    subprocess.run(
        ["git", "-C", str(cwd), "-c", "user.email=t@t", "-c", "user.name=t", *a],
        check=True, capture_output=True,
    )


@pytest.fixture()
def repo(tmp_path):
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    work = tmp_path / "work"
    subprocess.run(["git", "init", "-q", "-b", "main", str(work)], check=True)
    (work / "f.txt").write_text("x")
    git(work, "add", ".")
    git(work, "commit", "-qm", "init")
    git(work, "remote", "add", "origin", str(origin))
    git(work, "push", "-q", "origin", "main")
    git(work, "fetch", "-q", "origin")
    return work


def test_extract_blocks_from_real_pack(d):
    blocks = d.extract_blocks(PACK.read_text(encoding="utf-8"))
    for lane in ["P1", *d.ROUND_PARALLEL, "L12"]:
        assert lane in blocks
        assert blocks[lane].startswith(f"LANE = {lane}.")
        assert d.OLD_START in blocks[lane]


def test_extract_ignores_other_blocks(d):
    text = "```text\nhello\n```\n```text\nLANE = L3. x\nSTART: y\n```\n"
    assert list(d.extract_blocks(text)) == ["L3"]


def test_build_prompt_replaces_start(d):
    block = f"LANE = L5. hi\n{d.OLD_START} Load the skill.\nEND: ROUND DONE"
    p = d.build_prompt(block)
    assert "cd ~/Developer/roxira-platform" not in p
    assert p.splitlines()[1].startswith("START: you are already in a fresh worktree")
    assert "Load the skill." in p
    assert p.rstrip().endswith("exactly ROUND DONE or QUEUE EMPTY.")
    with pytest.raises(d.DispatchError):
        d.build_prompt("LANE = L5. no start here")


def test_model_map(d):
    for lane in ["P1", "L1", "L2", "L3", "L4", "L5", "L8"]:
        assert d.model_for(lane) == "gemini-4-hydrogen-high"
    for lane in ["L6", "L7", "L9", "L10", "L11", "L12"]:
        assert d.model_for(lane) == "gemini-3.8-flash-high"
    assert d.model_for("L5", "custom") == "custom"
    with pytest.raises(d.DispatchError):
        d.model_for("L99")


def test_kill_switch(d, capsys):
    assert d.main(["--lanes", "L5", "--dry-run"]) == 0
    d.state_dir().mkdir(parents=True)
    d.kill_file().write_text("")
    assert d.kill_active()
    assert d.main(["--lanes", "L5", "--dry-run"]) == 3
    args = d.parse_args(["--lanes", "L5"])
    assert d.run_lane("L5", args, ROOT, "x") is None
    assert "kill switch" in capsys.readouterr().out


def test_lock_handling(d):
    assert d.acquire_lock("L5")
    assert not d.acquire_lock("L5")  # our own pid is alive
    assert ("L5", os.getpid()) in d.live_locks()
    d.release_lock("L5")
    assert not (d.state_dir() / "L5.lock").exists()
    # stale lock (pid that is gone) is removed and re-acquired
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    (d.state_dir() / "L5.lock").write_text(str(p.pid))
    assert d.live_locks() == []
    assert d.acquire_lock("L5")
    d.release_lock("L5")


def test_parse_result_markers(d):
    def out(resp, status="SUCCESS"):
        return json.dumps({
            "status": status, "response": resp, "duration_seconds": 12,
            "num_turns": 3, "usage": {"total_tokens": 99},
        })

    r = d.parse_result(out("report\nROUND DONE"))
    assert (r["status"], r["marker"], r["duration"], r["turns"], r["tokens"]) == (
        "SUCCESS", "ROUND DONE", 12, 3, 99)
    assert d.parse_result(out("x QUEUE EMPTY"))["marker"] == "QUEUE EMPTY"
    assert d.parse_result(out("BLOCKED: reason"))["marker"] == "BLOCKED"
    assert d.parse_result(out("BLOCKED earlier ... then ROUND DONE"))["marker"] == "ROUND DONE"
    assert d.parse_result(out("nothing"))["marker"] == "none"
    assert d.parse_result("log noise\n" + out("QUEUE EMPTY"))["marker"] == "QUEUE EMPTY"
    assert d.parse_result("garbage")["status"] == "NO_JSON"
    row = d.summary_row("L5", "m", d.parse_result(out("ROUND DONE")), ts="T")
    assert row == "T\tL5\tm\tSUCCESS\t12\t3\t99\tROUND DONE"


def test_cleanup_decision(d, repo, tmp_path):
    wt = tmp_path / "wt1"
    git(repo, "worktree", "add", "-q", "--detach", str(wt), "origin/main")
    assert d.cleanup_decision(wt) == (True, "clean")
    (wt / "new.txt").write_text("y")
    assert d.cleanup_decision(wt) == (False, "uncommitted changes")
    git(wt, "add", ".")
    git(wt, "commit", "-qm", "local")
    assert d.cleanup_decision(wt) == (False, "unpushed commits")
    git(wt, "push", "-q", "origin", "HEAD:refs/heads/feature")
    git(wt, "fetch", "-q", "origin")
    assert d.cleanup_decision(wt) == (True, "clean")


def test_end_to_end_with_fake_agy(d, repo, tmp_path, monkeypatch, capsys):
    fake = tmp_path / "fake_agy"
    fake.write_text(
        "#!/bin/sh\n"
        'printf \'%s\\n\' \'{"conversation_id":"c","status":"SUCCESS","response":"done\\nQUEUE EMPTY",'
        '"duration_seconds":1,"num_turns":2,"usage":{"total_tokens":5}}\'\n'
    )
    fake.chmod(0o755)
    monkeypatch.setenv("AGY_BIN", str(fake))
    pack = repo / d.PACK_REL
    pack.parent.mkdir(parents=True)
    pack.write_text(f"```text\nLANE = L5. hi\n{d.OLD_START} go\nEND: x\n```\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "pack")
    git(repo, "push", "-q", "origin", "main")
    args = d.parse_args(["--lanes", "L5"])
    row = d.run_lane("L5", args, repo, "01020304")
    assert row and row.split("\t")[3:] == ["SUCCESS", "1", "2", "5", "QUEUE EMPTY"]
    assert "worktree removed" in capsys.readouterr().out
    assert not (d.worktree_root() / "agy-L5-01020304").exists()
    assert d.summary_file().read_text().count("\n") == 1
    assert not (d.state_dir() / "L5.lock").exists()
    d.show_status()
    assert "L5" in capsys.readouterr().out


def test_dry_run_creates_nothing(d, capsys):
    assert d.main(["--round", "--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "agy-P1-" in out and "gemini-4-hydrogen-high" in out
    assert not d.worktree_root().exists()
    assert not d.log_dir().exists()


def test_quota_fallback_helpers(d):
    assert d.quota_hit("error: Your AI credits balance is too low to continue.")
    assert d.quota_hit('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED"}')
    assert not d.quota_hit("some other failure")
    assert d.opencode_result("... ROUND DONE", 0) == {
        "status": "SUCCESS", "duration": "", "turns": "", "tokens": "", "marker": "ROUND DONE"}
    assert d.opencode_result("", 1)["status"] == "EXIT_1"
    assert d.oc_model_for("L5") == d.OC_STRONG
    assert d.oc_model_for("L9") == d.OC_LIGHT
