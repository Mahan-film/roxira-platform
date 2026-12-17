"""Offline unit tests for scripts/dev/hub_autopilot.sh using a stub gh CLI."""

from __future__ import annotations

import json
import os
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
            import json, sys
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
            elif args[:1] == ["api"]:
                print("")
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


def test_dispatches_selective_review_desk_and_enqueues_clean_pr(tmp_path: Path) -> None:
    sha_clean = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sha_stale = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    state = {
        "runs": [{"status": "completed", "databaseId": 1}],
        "prs": [
            {"number": 2001, "title": "feat: safe module", "isDraft": False, "headRefName": "feat/safe", "files": [{"path": "scripts/dev/foo.py"}]},
            {"number": 2002, "title": "feat: needs desk", "isDraft": False, "headRefName": "feat/stale", "files": [{"path": "scripts/dev/bar.py"}]},
        ],
        "views": {
            "2001": {
                "headRefOid": sha_clean,
                "comments": [{"body": f"Cross-family review @ {sha_clean}\nVerdict: no blocker"}],
                "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": "scripts/dev/foo.py"}],
            },
            "2002": {
                "headRefOid": sha_stale,
                "comments": [{"body": "Cross-family review @ oldsha\nVerdict: no blocker"}],
                "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": "scripts/dev/bar.py"}],
            },
        },
    }
    res, calls = _run_autopilot(tmp_path, state)
    assert res.returncode == 0, res.stderr
    assert "queued #2001" in res.stdout
    assert "dispatched review-desk -f pr=2002" in res.stdout
    assert "pr edit 2001 --repo Mahan-film/roxira-platform --add-label merge-queue" in calls
    assert "pr merge 2001 --repo Mahan-film/roxira-platform --squash" in calls
    assert "workflow run review-desk.yml --repo Mahan-film/roxira-platform -f pr=2002" in calls


def test_skips_dispatch_when_review_desk_is_in_progress(tmp_path: Path) -> None:
    sha = "3333333ccccccccccccccccccccccccccccccccc"
    state = {
        "runs": [{"status": "in_progress", "databaseId": 99}],
        "prs": [
            {"number": 2003, "title": "feat: waiting", "isDraft": False, "headRefName": "feat/wait", "files": [{"path": "docs/x.md"}]},
        ],
        "views": {
            "2003": {
                "headRefOid": sha,
                "comments": [],
                "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": "docs/x.md"}],
            },
        },
    }
    res, calls = _run_autopilot(tmp_path, state)
    assert res.returncode == 0, res.stderr
    assert "desk run active" in res.stdout
    assert "workflow run review-desk.yml" not in calls


def test_protected_globs_synced_and_blocks_without_owner_ok(tmp_path: Path) -> None:
    data = tomllib.loads(EXAMPLE_TOML.read_text(encoding="utf-8"))
    assert "**/migrations/**" in data["protected_globs"]
    sha = "4444444ddddddddddddddddddddddddddddddddd"
    mig_path = "output_apps/enterprise_hub/migrations/1789999999000-SafeFutureMig.ts"
    state = {
        "runs": [],
        "prs": [
            {"number": 2004, "title": "feat: new migration", "isDraft": False, "headRefName": "feat/mig", "files": [{"path": mig_path}]},
            {"number": 2005, "title": "feat: approved migration", "isDraft": False, "headRefName": "feat/mig2", "files": [{"path": "output_apps/enterprise_hub/migrations/1789999998000-ApprovedMig.ts"}]},
        ],
        "views": {
            "2004": {
                "headRefOid": sha,
                "comments": [{"body": f"Cross-family review @ {sha}\nVerdict: no blocker"}],
                "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": mig_path}],
            },
            "2005": {
                "headRefOid": sha,
                "comments": [
                    {"body": f"Cross-family review @ {sha}\nVerdict: no blocker"},
                    {"body": f"OWNER-OK #2005 {sha[:7]}"},
                ],
                "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": "output_apps/enterprise_hub/migrations/1789999998000-ApprovedMig.ts"}],
            },
        },
    }
    res, calls = _run_autopilot(tmp_path, state)
    assert res.returncode == 0, res.stderr
    assert "needs-owner-ok #2004 4444444" in res.stdout
    assert "pr merge 2004" not in calls
    assert "queued #2005" in res.stdout
    assert "pr merge 2005" in calls


def test_detects_stale_migration_and_respects_reserved_1740_id(tmp_path: Path) -> None:
    sha = "5555555eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    stale_mig = "output_apps/enterprise_hub/migrations/1789900001000-StaleMig.ts"
    other_mig = "output_apps/enterprise_hub/migrations/1789900154000-OtherOpenMig.ts"
    state = {
        "runs": [],
        "prs": [
            {"number": 2006, "title": "feat: stale mig", "isDraft": False, "headRefName": "feat/stale-mig", "files": [{"path": stale_mig}]},
            {"number": 2007, "title": "WIP: reserved neighbor", "isDraft": True, "headRefName": "feat/other", "files": [{"path": other_mig}]},
        ],
        "views": {
            "2006": {
                "headRefOid": sha,
                "comments": [],
                "statusCheckRollup": [{"name": "Migration ids + Squawk (new migrations only)", "conclusion": "FAILURE"}],
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "UNSTABLE",
                "autoMergeRequest": None,
                "labels": [],
                "files": [{"path": stale_mig}],
            },
        },
    }
    res, calls = _run_autopilot(tmp_path, state, extra_args=["--dry-run"])
    assert res.returncode == 0, res.stderr
    # 1789900154000 + 1000 = 1789900155000 is reserved for #1740 -> must jump to 1789900156000
    assert "would fix-migration #2006 (next_id=1789900156000" in res.stdout
    assert "pr merge 2006" not in calls
