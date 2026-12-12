from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts/ops/ci_box/14_root_headless_upower_cache.sh"


def _run_script(args: list[str], env_overrides: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    if env_overrides:
        env.update(env_overrides)
    return subprocess.run(
        ["bash", str(SCRIPT_PATH), *args],
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )


def test_script_syntax_and_print_dropins(tmp_path: Path):
    syntax = subprocess.run(["bash", "-n", str(SCRIPT_PATH)], text=True, capture_output=True, check=False)
    assert syntax.returncode == 0, syntax.stderr

    res = _run_script(
        ["--print"],
        {
            "ROXIRA_LOGIND_DIR": str(tmp_path / "logind"),
            "ROXIRA_UPOWER_DIR": str(tmp_path / "upower"),
            "ROXIRA_SYSTEMD_DIR": str(tmp_path / "systemd"),
            "ROXIRA_REGISTRY_CONFIG_DIR": str(tmp_path / "reg-cfg"),
            "ROXIRA_REGISTRY_DATA_DIR": "/srv/data/docker-registry-cache",
        },
    )
    assert res.returncode == 0, res.stderr
    out = res.stdout
    assert "99-headless.conf" in out
    assert "HandleLidSwitch=ignore" in out
    assert "HandleLidSwitchExternalPower=ignore" in out
    assert "IgnoreLid=true" in out
    assert "UsePercentageForPolicy=false" in out
    assert "registry:3.1.2" in out
    assert "127.0.0.1:5000:5000" in out
    assert "/srv/data/docker-registry-cache" in out


def test_dry_run_creates_no_files(tmp_path: Path):
    logind = tmp_path / "logind"
    upower = tmp_path / "upower"
    daemon_json = tmp_path / "docker/daemon.json"
    res = _run_script(
        ["--dry-run"],
        {
            "ROXIRA_LOGIND_DIR": str(logind),
            "ROXIRA_UPOWER_DIR": str(upower),
            "ROXIRA_DOCKER_DAEMON_JSON": str(daemon_json),
        },
    )
    assert res.returncode == 0, res.stderr
    assert "[dry-run]" in res.stdout
    assert "registry:3.1.2" in res.stdout
    assert not logind.exists()
    assert not upower.exists()
    assert not daemon_json.exists()


def test_daemon_json_mirror_merge_preserves_existing_keys(tmp_path: Path):
    daemon_json = tmp_path / "daemon.json"
    daemon_json.write_text(json.dumps({"log-driver": "json-file"}) + "\n", encoding="utf-8")

    # Source only the merge_daemon_json helper logic indirectly via bash function execution
    cmd = f'source "{SCRIPT_PATH}"; merge_daemon_json "{daemon_json}"'
    proc = subprocess.run(["bash", "-c", cmd], text=True, capture_output=True, check=False)
    assert proc.returncode == 0, proc.stderr

    parsed = json.loads(daemon_json.read_text(encoding="utf-8"))
    assert parsed["log-driver"] == "json-file"
    assert parsed["registry-mirrors"][0] == "http://127.0.0.1:5000"
