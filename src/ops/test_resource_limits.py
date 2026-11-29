"""B8 (#965): scripts/ops/ci_box/13_root_resource_limits.sh renders the expected drop-ins."""

from __future__ import annotations

import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ops/ci_box/13_root_resource_limits.sh"


def printed() -> dict[str, str]:
    out = subprocess.run(["bash", str(SCRIPT), "--print"], check=True, capture_output=True, text=True,
                         env={"PATH": "/usr/bin:/bin", "ROXIRA_LANE_USER": "nobody-such-user"}).stdout
    parts: dict[str, str] = {}
    name = None
    for line in out.splitlines():
        if line.startswith("### "):
            name = line[4:]
            parts[name] = ""
        elif name:
            parts[name] += line + "\n"
    return parts


class ResourceLimits(unittest.TestCase):
    def test_syntax(self) -> None:
        subprocess.run(["bash", "-n", str(SCRIPT)], check=True)

    def test_phone_first(self) -> None:
        p = printed()
        self.assertIn("[Slice]\nCPUWeight=400\nMemoryLow=2G\n", p["system.slice"])
        for u in ("voice-ai-agent.service", "voice-ai-tts.service"):
            self.assertIn("[Service]\nCPUWeight=1000\n", p[u])

    def test_lanes_capped_below_phone(self) -> None:
        lane = printed()["user-1002.slice"]  # unknown user falls back to uid 1002
        self.assertIn("CPUWeight=50\n", lane)
        self.assertIn("MemoryHigh=6G\n", lane)
        self.assertIn("MemoryMax=8G\n", lane)

    def test_own_drop_in_only(self) -> None:
        text = SCRIPT.read_text()
        self.assertIn("NAME=60-roxira-b8.conf", text)
        self.assertNotIn("systemctl revert", text.replace("(systemctl revert would", ""))


if __name__ == "__main__":
    unittest.main()
