"""Unit tests for the v2-aware box-proxy wrapper (scripts/ops/ci_box/proxy/box-proxy).

The wrapper runs against a temp drop-in path and a fake systemctl that records every call, so the tests
can assert that, with sing-box as the backend, xray is never started, restarted or stopped (Conflicts=
would stop sing-box and cut the box's egress), and that docker restarts only when the drop-in changes.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / "scripts/ops/ci_box/proxy/box-proxy"
SCRIPT_02 = ROOT / "scripts/ops/ci_box/02_root_disk_proxy.sh"
SCRIPT_03 = ROOT / "scripts/ops/ci_box/03_root_phone_user_proxy.sh"
SCRIPT_05 = ROOT / "scripts/ops/ci_box/05_root_phone_stack.sh"

DROPIN = (
    "[Service]\n"
    "Environment=HTTP_PROXY=http://127.0.0.1:10809\n"
    "Environment=HTTPS_PROXY=http://127.0.0.1:10809\n"
    "Environment=NO_PROXY=localhost,127.0.0.1,192.168.0.0/16,ghcr.io,quay.io\n"
)

# Fake systemctl: logs its argv; roxira-singbox is enabled/active when FAKE_SB is 1 / FAKE_SB_ACTIVE is 1.
FAKE_SYSTEMCTL = """#!/bin/bash
echo "$*" >> "$FAKE_LOG"
unit=""
for a in "$@"; do case "$a" in *.service|xray|docker) unit="$a";; esac; done
case "$1" in
  is-enabled) [ "$unit" = roxira-singbox.service ] && [ "${FAKE_SB:-0}" = 1 ] && exit 0; exit 1;;
  is-active)
    if [ "$unit" = roxira-singbox.service ]; then on="${FAKE_SB_ACTIVE:-0}"; else on="${FAKE_XRAY_ACTIVE:-0}"; fi
    if [ "$on" = 1 ]; then [ "$2" = --quiet ] || echo active; exit 0; fi
    [ "$2" = --quiet ] || echo inactive; exit 3;;
esac
exit 0
"""


class Box:
    """A temp sandbox holding a path-patched copy of the wrapper and fake tools."""

    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.drop = tmp / "docker.service.d/proxy.conf"
        self.cfg = tmp / "xray/config.json"
        self.log = tmp / "systemctl.log"
        self.bin = tmp / "bin"
        self.bin.mkdir()
        for name, body in (
            ("systemctl", FAKE_SYSTEMCTL),
            ("sleep", "#!/bin/bash\nexit 0\n"),
            ("curl", "#!/bin/bash\nprintf 204\n"),
        ):
            tool = self.bin / name
            tool.write_text(body, encoding="utf-8")
            tool.chmod(0o755)
        text = WRAPPER.read_text(encoding="utf-8")
        assert "DROP=/etc/systemd/system/docker.service.d/proxy.conf\n" in text
        assert "CFG=/etc/xray/config.json\n" in text
        text = text.replace(
            "DROP=/etc/systemd/system/docker.service.d/proxy.conf\n", f"DROP={self.drop}\n"
        ).replace("CFG=/etc/xray/config.json\n", f"CFG={self.cfg}\n")
        self.script = tmp / "box-proxy"
        self.script.write_text(text, encoding="utf-8")
        self.script.chmod(0o755)

    def run(self, verb: str, sb: bool, sb_active: bool | None = None) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env.update(
            PATH=f"{self.bin}:{env.get('PATH', '')}",
            FAKE_LOG=str(self.log),
            FAKE_SB="1" if sb else "0",
            FAKE_SB_ACTIVE="1" if (sb if sb_active is None else sb_active) else "0",
        )
        return subprocess.run(["bash", str(self.script), verb], env=env, capture_output=True, text=True)

    def calls(self) -> list[str]:
        return self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []

    def reset_log(self) -> None:
        self.log.unlink(missing_ok=True)


def xray_calls(calls: list[str]) -> list[str]:
    return [c for c in calls if c.split()[-1:] in (["xray"], ["xray.service"]) and not c.startswith("is-")]


class TestBoxProxyWrapper(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.box = Box(Path(self._tmp.name))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_shell_syntax(self) -> None:
        for script in (WRAPPER, SCRIPT_02, SCRIPT_03):
            subprocess.run(["bash", "-n", str(script)], check=True)

    def test_setup_scripts_install_the_canonical_copy(self) -> None:
        for script in (SCRIPT_02, SCRIPT_03):
            text = script.read_text(encoding="utf-8")
            self.assertNotIn("<<'TOGGLE'", text, f"{script.name} still writes its own box-proxy")
            self.assertIn('install -m 755 -o root -g root "$BOX_PROXY_SRC" /usr/local/bin/box-proxy', text)
            self.assertIn("/proxy/box-proxy", text)

    def test_singbox_on_never_touches_xray(self) -> None:
        res = self.box.run("on", sb=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(xray_calls(self.box.calls()), [])
        self.assertEqual(self.box.drop.read_text(encoding="utf-8"), DROPIN)
        self.assertIn("restart docker", self.box.calls())
        self.assertNotIn("public.ecr.aws", self.box.drop.read_text(encoding="utf-8"))

    def test_singbox_on_starts_singbox_when_enabled_but_inactive(self) -> None:
        res = self.box.run("on", sb=True, sb_active=False)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("start roxira-singbox.service", self.box.calls())
        self.assertEqual(xray_calls(self.box.calls()), [])

    def test_on_twice_restarts_docker_once(self) -> None:
        self.assertEqual(self.box.run("on", sb=True).returncode, 0)
        self.box.reset_log()
        res = self.box.run("on", sb=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn("restart docker", self.box.calls())
        self.assertIn("unchanged", res.stdout)

    def test_on_rewrites_a_stale_dropin(self) -> None:
        self.box.drop.parent.mkdir(parents=True)
        self.box.drop.write_text("[Service]\nEnvironment=NO_PROXY=public.ecr.aws\n", encoding="utf-8")
        self.assertEqual(self.box.run("on", sb=True).returncode, 0)
        self.assertEqual(self.box.drop.read_text(encoding="utf-8"), DROPIN)
        self.assertIn("restart docker", self.box.calls())

    def test_singbox_off_stops_singbox_not_xray(self) -> None:
        # Kill switch #11 keeps its meaning: off stops the active proxy. It must never call xray.
        self.assertEqual(self.box.run("on", sb=True).returncode, 0)
        self.box.reset_log()
        res = self.box.run("off", sb=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertFalse(self.box.drop.exists())
        self.assertIn("stop roxira-singbox.service", self.box.calls())
        self.assertEqual(xray_calls(self.box.calls()), [])

    def test_off_without_dropin_does_not_restart_docker(self) -> None:
        self.assertEqual(self.box.run("off", sb=True).returncode, 0)
        self.assertNotIn("restart docker", self.box.calls())

    def test_singbox_install_is_refused(self) -> None:
        res = self.box.run("install", sb=True)
        self.assertEqual(res.returncode, 1)
        self.assertIn("refused", res.stdout)
        self.assertFalse(self.box.cfg.exists())

    def test_singbox_test_probes_both_legs(self) -> None:
        res = self.box.run("test", sb=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("via proxy: registry-1.docker.io 204", res.stdout)
        self.assertIn("leg primary (10820): 204", res.stdout)
        self.assertIn("leg hy2 (10821): 204", res.stdout)
        self.assertEqual(xray_calls(self.box.calls()), [])

    def test_status_reports_backend_and_keeps_the_phone_stack_contract(self) -> None:
        res = self.box.run("status", sb=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("backend: singbox", res.stdout)
        self.assertIn("roxira-singbox: active", res.stdout)
        self.assertIn("xray: inactive", res.stdout)
        self.assertIn("docker direct", res.stdout)  # 05_root_phone_stack.sh greps this exact string
        self.assertIn("grep -q 'docker direct'", SCRIPT_05.read_text(encoding="utf-8"))
        self.box.run("on", sb=True)
        self.assertIn("docker via proxy", self.box.run("status", sb=True).stdout)

    def test_legacy_xray_backend_unchanged(self) -> None:
        self.box.cfg.parent.mkdir(parents=True)
        self.box.cfg.write_text('{"inbounds": []}', encoding="utf-8")
        res = self.box.run("on", sb=False)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("restart xray", self.box.calls())
        self.assertEqual(self.box.drop.read_text(encoding="utf-8"), DROPIN)
        self.box.reset_log()
        self.assertEqual(self.box.run("off", sb=False).returncode, 0)
        self.assertIn("stop xray", self.box.calls())

    def test_legacy_on_without_config_fails(self) -> None:
        res = self.box.run("on", sb=False)
        self.assertEqual(res.returncode, 1)
        self.assertFalse(self.box.drop.exists())

    def test_unknown_verb(self) -> None:
        self.assertEqual(self.box.run("restart", sb=True).returncode, 2)


if __name__ == "__main__":
    unittest.main()
