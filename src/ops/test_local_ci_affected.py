"""Unit tests for scripts/dev/local_ci.sh --affected mode (#1739)."""

from __future__ import annotations

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/dev/local_ci.sh"


def test_local_ci_syntax_and_affected_flag_help() -> None:
    syntax = subprocess.run(["bash", "-n", str(SCRIPT)], capture_output=True, text=True)
    assert syntax.returncode == 0, syntax.stderr

    help_res = subprocess.run(["bash", str(SCRIPT), "--help"], capture_output=True, text=True)
    assert help_res.returncode == 0
    assert "--affected" in help_res.stdout
    assert "LOCAL_CI_AFFECTED" in help_res.stdout


def test_local_ci_affected_skips_heavy_scans() -> None:
    text = SCRIPT.read_text(encoding="utf-8")
    assert "--affected)" in text
    assert "skipped in --affected mode" in text
    assert "--findRelatedTests" in text
