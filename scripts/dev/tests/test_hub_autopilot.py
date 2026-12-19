"""Offline unit tests for scripts/dev/hub_autopilot.sh using a stub gh CLI."""

from __future__ import annotations

import json
import os
import re
import subprocess
import textwrap
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "scripts/dev/hub_autopilot.sh"
EXAMPLE_TOML = ROOT / "scripts/ops/ci_box/merge_gate/merge_gate.example.toml"


def _make_stub_gh(bin_dir: Path, state_file: Path, log_file: Path) -> Path:
    gh = bin_dir / "gh"
    gh.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import json, re, sys
            from pathlib import Path

            state = json.loads(Path({str(state_file)!r}).read_text())
            Path({str(log_file)!r}).open("a").write(" ".join(sys.argv[1:]) + "\\n")
            args = sys.argv[1:]
            if args[:2] == ["pr", "list"]:
                print(json.dumps(state["prs"]))
            elif args[:2] == ["run", "list"]:
                print(json.dumps(state.get("runs", [])))
            elif args[:2] == ["pr", "view"]:
                pr_num = str(args[2])
                print(json.dumps(state["views"][pr_num]))
            elif args[:2] in (["workflow", "run"], ["pr", "edit"], ["pr", "merge"]):
                pass
            elif args[:1] == ["api"] and len(args) >= 2:
                m = re.search(r"/issues/(\\d+)/comments", args[1])
                if m:
                    num = m.group(1)
                    print(json.dumps(state.get("comments", {{}}).get(num, [])))
                else:
                    print("[]")
            else:
                sys.exit(0)
            """
        ),
        encoding="utf-8",
    )
    gh.chmod(0o755)
    return gh


def _run_autopilot(
    tmp_path: Path,
    state: dict,
    extra_args: list[str] | None = None,
    extra_env: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    state_file = tmp_path / "gh_state.json"
    log_file = tmp_path / "gh_calls.log"
    state_file.write_text(json.dumps(state), encoding="utf-8")
    log_file.write_text("", encoding="utf-8")
    _make_stub_gh(bin_dir, state_file, log_file)

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:{env['PATH']}"
    env["HUB_NO_GIT_FETCH"] = "1"
    env["HUB_AUTOPILOT_STATE"] = str(tmp_path / "state.last")
    env["HUB_AUTOPILOT_LOCK"] = str(tmp_path / "autopilot.lock")
    env["HUB_AUTOPILOT_KILL"] = str(tmp_path / "autopilot.KILL")
    env["MERGE_GATE_CONFIG"] = str(EXAMPLE_TOML)
    env["MERGE_GATE_PAUSE_FILE"] = str(tmp_path / "merge-gate.PAUSE")
    if extra_env:
        env.update(extra_env)

    res = subprocess.run(
        ["bash", str(SCRIPT), "--no-lock", *(extra_args or [])],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
    )
    return res, log_file.read_text(encoding="utf-8")


def _bot_comment(body: str) -> dict:
    return {"user": {"id": 41898282, "login": "github-actions[bot]"}, "body": body}


def test_default_safe_mode_and_maintenance_only_skip_mutations(tmp_path: Path) -> None:
    sha_clean = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sha_stale = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    state = {
        "runs": [{"status": "completed", "databaseId": 1}],
        "prs": [
            {"number": 2001, "title": "feat: safe", "isDraft": False, "headRefName": "feat/safe", "files": [{"path": "scripts/dev/foo.py"}], "labels": []},
            {"number": 2002, "title": "feat: stale", "isDraft": False, "headRefName": "feat/stale", "files": [{"path": "scripts/dev/bar.py"}], "labels": []},
        ],
        "views": {
            "2001": {"headRefOid": sha_clean, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "scripts/dev/foo.py"}]},
            "2002": {"headRefOid": sha_stale, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "scripts/dev/bar.py"}]},
        },
        "comments": {
            "2001": [_bot_comment(f"Cross-family review @ {sha_clean}\nVerdict: no blocker")],
            "2002": [_bot_comment("Cross-family review @ oldsha\nVerdict: no blocker")],
        },
    }
    res, calls = _run_autopilot(tmp_path, state)
    assert res.returncode == 0, res.stderr
    assert "no-merge: would queue #2001" in res.stdout
    assert "no-dispatch: would dispatch review-desk -f pr=2002" in res.stdout
    assert "pr merge" not in calls
    assert "pr edit" not in calls
    assert "workflow run" not in calls

    res_m, calls_m = _run_autopilot(tmp_path, state, extra_args=["--maintenance-only", "--allow-merge", "--allow-dispatch"])
    assert res_m.returncode == 0, res_m.stderr
    assert "pr merge" not in calls_m
    assert "workflow run" not in calls_m


def test_dispatches_selective_review_desk_and_enqueues_clean_pr(tmp_path: Path) -> None:
    sha_clean = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sha_stale = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    state = {
        "runs": [{"status": "completed", "databaseId": 1}],
        "prs": [
            {"number": 2001, "title": "feat: safe module", "isDraft": False, "headRefName": "feat/safe", "files": [{"path": "scripts/dev/foo.py"}], "labels": []},
            {"number": 2002, "title": "feat: needs desk", "isDraft": False, "headRefName": "feat/stale", "files": [{"path": "scripts/dev/bar.py"}], "labels": []},
        ],
        "views": {
            "2001": {"headRefOid": sha_clean, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "scripts/dev/foo.py"}]},
            "2002": {"headRefOid": sha_stale, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "scripts/dev/bar.py"}]},
        },
        "comments": {
            "2001": [_bot_comment(f"Cross-family review @ {sha_clean}\nVerdict: no blocker")],
            "2002": [_bot_comment("Cross-family review @ oldsha\nVerdict: no blocker")],
        },
    }
    res, calls = _run_autopilot(tmp_path, state, extra_args=["--allow-merge", "--allow-dispatch"])
    assert res.returncode == 0, res.stderr
    assert "queued #2001" in res.stdout
    assert "dispatched review-desk -f pr=2002" in res.stdout
    assert "pr edit 2001 --repo Mahan-film/roxira-platform --add-label merge-queue" in calls
    assert "pr merge 2001 --repo Mahan-film/roxira-platform --squash" in calls
    assert "workflow run review-desk.yml --repo Mahan-film/roxira-platform -f pr=2002" in calls


def test_held_pr_filtered_before_pr_view_and_pause_blocks_merge(tmp_path: Path) -> None:
    sha = "7777777fffffffffffffffffffffffffffffffff"
    pause_file = tmp_path / "PAUSE"
    pause_file.write_text("main red\n", encoding="utf-8")
    state = {
        "runs": [],
        "prs": [
            {"number": 2090, "title": "feat: blocked label", "isDraft": False, "headRefName": "feat/held", "files": [{"path": "docs/a.md"}], "labels": [{"name": "needs-human"}]},
            {"number": 2091, "title": "feat: clean ready", "isDraft": False, "headRefName": "feat/ready", "files": [{"path": "docs/b.md"}], "labels": []},
        ],
        "views": {
            "2091": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "docs/b.md"}]},
        },
        "comments": {
            "2091": [_bot_comment(f"Cross-family review @ {sha}\nVerdict: no blocker")],
        },
    }
    res, calls = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge", "--allow-dispatch"],
        extra_env={"MERGE_GATE_PAUSE_FILE": str(pause_file)},
    )
    assert res.returncode == 0, res.stderr
    assert "held     #2090 (label)" in res.stdout
    assert "pr view 2090" not in calls
    assert "merge-gate PAUSE active" in res.stdout
    assert "merge-gate-paused: would queue #2091" in res.stdout
    assert "pr merge 2091" not in calls


def test_skips_dispatch_when_review_desk_is_in_progress(tmp_path: Path) -> None:
    sha = "3333333ccccccccccccccccccccccccccccccccc"
    state = {
        "runs": [{"status": "in_progress", "databaseId": 99}],
        "prs": [
            {"number": 2003, "title": "feat: waiting", "isDraft": False, "headRefName": "feat/wait", "files": [{"path": "docs/x.md"}], "labels": []},
        ],
        "views": {
            "2003": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "docs/x.md"}]},
        },
        "comments": {"2003": []},
    }
    res, calls = _run_autopilot(tmp_path, state, extra_args=["--allow-merge", "--allow-dispatch"])
    assert res.returncode == 0, res.stderr
    assert "desk run active" in res.stdout
    assert "workflow run review-desk.yml" not in calls
    assert "workflow run" not in calls


def test_protected_globs_synced_and_requires_numeric_owner_and_review_author_ids(tmp_path: Path) -> None:
    data = tomllib.loads(EXAMPLE_TOML.read_text(encoding="utf-8"))
    assert "**/migrations/**" in data["protected_globs"]
    sha = "4444444ddddddddddddddddddddddddddddddddd"
    mig_path = "output_apps/enterprise_hub/migrations/1789999999000-SafeFutureMig.ts"
    state = {
        "runs": [],
        "prs": [
            {"number": 2004, "title": "feat: spoofed owner-ok", "isDraft": False, "headRefName": "feat/mig", "files": [{"path": mig_path}], "labels": []},
            {"number": 2005, "title": "feat: verified owner-ok", "isDraft": False, "headRefName": "feat/mig2", "files": [{"path": "output_apps/enterprise_hub/migrations/1789999998000-ApprovedMig.ts"}], "labels": []},
            {"number": 2008, "title": "feat: spoofed desk comment", "isDraft": False, "headRefName": "feat/spoof-desk", "files": [{"path": "docs/c.md"}], "labels": []},
        ],
        "views": {
            "2004": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": mig_path}]},
            "2005": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "output_apps/enterprise_hub/migrations/1789999998000-ApprovedMig.ts"}]},
            "2008": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": "docs/c.md"}]},
        },
        "comments": {
            "2004": [
                _bot_comment(f"Cross-family review @ {sha}\nVerdict: no blocker"),
                {"user": {"id": 999999999, "login": "random-user"}, "body": f"OWNER-OK #2004 {sha[:7]}"},
            ],
            "2005": [
                _bot_comment(f"Cross-family review @ {sha}\nVerdict: no blocker"),
                {"user": {"id": 243877284, "login": "owner"}, "body": f"OWNER-OK #2005 {sha[:7]}"},
            ],
            "2008": [
                {"user": {"id": 888888888, "login": "evil"}, "body": f"Cross-family review @ {sha}\nVerdict: no blocker"},
            ],
        },
    }
    res, calls = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge", "--allow-dispatch"],
        extra_env={"HUB_OWNER_APPROVER_IDS": "243877284", "HUB_REVIEW_AUTHOR_IDS": "41898282"},
    )
    assert res.returncode == 0, res.stderr
    assert "needs-owner-ok #2004 4444444" in res.stdout
    assert "pr merge 2004" not in calls
    assert "queued #2005" in res.stdout
    assert "pr merge 2005" in calls
    assert "dispatched review-desk -f pr=2008" in res.stdout
    assert "pr merge 2008" not in calls


def test_detects_stale_migration_and_respects_reserved_1740_id(tmp_path: Path) -> None:
    sha = "5555555eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    stale_mig = "output_apps/enterprise_hub/migrations/1789900001000-StaleMig.ts"
    other_mig = "output_apps/enterprise_hub/migrations/1789900154000-OtherOpenMig.ts"
    state = {
        "runs": [],
        "prs": [
            {"number": 2006, "title": "feat: stale mig", "isDraft": False, "headRefName": "feat/stale-mig", "files": [{"path": stale_mig}], "labels": []},
            {"number": 2007, "title": "WIP: reserved neighbor", "isDraft": True, "headRefName": "feat/other", "files": [{"path": other_mig}], "labels": []},
        ],
        "views": {
            "2006": {"headRefOid": sha, "statusCheckRollup": [{"name": "Migration ids + Squawk (new migrations only)", "conclusion": "FAILURE"}], "mergeable": "MERGEABLE", "mergeStateStatus": "UNSTABLE", "autoMergeRequest": None, "labels": [], "files": [{"path": stale_mig}]},
        },
        "comments": {"2006": []},
    }
    res, calls = _run_autopilot(tmp_path, state, extra_args=["--dry-run"])
    assert res.returncode == 0, res.stderr
    assert "would fix-migration #2006 (next_id=1789900156000" in res.stdout
    assert "pr merge 2006" not in calls
    m = re.search(r"next_id=(\d+)", res.stdout)
    assert m, res.stdout
    next_id = m.group(1)
    assert next_id == "1789900156000"


def test_invalid_id_env_fails_closed_and_empty_config_refuses_protected_merge(tmp_path: Path) -> None:
    sha = "6666666aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    mig_path = "output_apps/enterprise_hub/migrations/1789999999000-ProtectedMig.ts"
    state = {
        "runs": [],
        "prs": [
            {"number": 2010, "title": "feat: protected", "isDraft": False, "headRefName": "feat/mig", "files": [{"path": mig_path}], "labels": []},
        ],
        "views": {
            "2010": {"headRefOid": sha, "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}], "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "autoMergeRequest": None, "labels": [], "files": [{"path": mig_path}]},
        },
        "comments": {
            "2010": [
                _bot_comment(f"Cross-family review @ {sha}\nVerdict: no blocker"),
                {"user": {"id": 243877284, "login": "owner"}, "body": f"OWNER-OK #2010 {sha[:7]}"},
            ],
        },
    }

    # 1. Invalid non-empty HUB_OWNER_APPROVER_IDS fails closed (never falls back silently)
    res_bad_env, calls_bad = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge"],
        extra_env={"HUB_OWNER_APPROVER_IDS": "abc"},
    )
    assert res_bad_env.returncode != 0
    assert "HUB_OWNER_APPROVER_IDS" in res_bad_env.stderr
    assert "pr merge" not in calls_bad

    # 2. Invalid non-empty HUB_REVIEW_AUTHOR_IDS also fails closed
    res_bad_rev, calls_rev = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge"],
        extra_env={"HUB_REVIEW_AUTHOR_IDS": "123,bad"},
    )
    assert res_bad_rev.returncode != 0
    assert "HUB_REVIEW_AUTHOR_IDS" in res_bad_rev.stderr
    assert "pr merge" not in calls_rev

    # 3. Empty owner_approver_ids = [] in config intentionally refuses protected-path auto-merge
    res_empty_cfg, calls_empty = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge"],
    )
    assert res_empty_cfg.returncode == 0, res_empty_cfg.stderr
    assert "owner_approver_ids = [] intentionally refuses protected-path auto-merge" in res_empty_cfg.stderr
    assert "needs-owner-ok #2010" in res_empty_cfg.stdout
    assert "pr merge 2010" not in calls_empty

    # 4. Missing owner_approver_ids key in TOML reports missing key distinctly and still fails closed
    no_key_toml = tmp_path / "missing_owner_key.toml"
    lines = [
        ln for ln in EXAMPLE_TOML.read_text(encoding="utf-8").splitlines()
        if not ln.strip().startswith("owner_approver_ids")
    ]
    no_key_toml.write_text("\n".join(lines) + "\n", encoding="utf-8")
    res_missing_key, calls_missing = _run_autopilot(
        tmp_path,
        state,
        extra_args=["--allow-merge"],
        extra_env={"MERGE_GATE_CONFIG": str(no_key_toml)},
    )
    assert res_missing_key.returncode == 0, res_missing_key.stderr
    assert "owner_approver_ids key is missing from config" in res_missing_key.stderr
    assert "needs-owner-ok #2010" in res_missing_key.stdout
    assert "pr merge 2010" not in calls_missing
