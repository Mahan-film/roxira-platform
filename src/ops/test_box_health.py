"""Offline unit tests for scripts/ops/ci_box/box_health/box_health.py (B5, #1555)."""

from __future__ import annotations

import http.server
import importlib.util
import json
import re
import subprocess
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PKG = ROOT / "scripts/ops/ci_box/box_health"
bh = None
NOW = 1_800_000_000


def setUpModule():
    global bh
    spec = importlib.util.spec_from_file_location("box_health", PKG / "box_health.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    bh = mod


class BoxHealthTests(unittest.TestCase):
    def test_collect_and_format_line_from_fixtures(self):
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            box_state = root / "box"
            gate_state = root / "gate"
            data_dir = root / "srv"
            www = root / "www"
            for d in (box_state, gate_state, data_dir, www):
                d.mkdir()
            (box_state / "mirror.last").write_text("OK 2026-11-28T22:18:00Z\n")
            (box_state / "backup.last").write_text("OK 2026-11-28T03:52:00Z snapshots=7\n")
            (box_state / "export.last").write_text("OK 2026-11-22T03:30:00Z\n")
            (box_state / "backup-drill.last").write_text("OK 2026-11-27T04:00:00Z repo=primary\n")
            (gate_state / "KILL").touch()
            root_restic = root / "root-last-backup"
            root_restic.write_text("2026-11-27T03:20:00Z OK snapshots=5\n")
            meminfo = root / "meminfo"
            meminfo.write_text("MemTotal:       25165824 kB\nMemAvailable:   12582912 kB\n")
            status_json = www / "status.json"
            status_json.write_text(
                json.dumps(
                    {
                        "generated": NOW - 120,
                        "phone": {
                            "units": {"agent": {"active": "active"}},
                            "containers": {"sip": {"state": "ok"}, "bridge": {"state": "ok"}},
                            "missing_roles": [],
                            "sip": {"registrations": ["Registered"]},
                        },
                    }
                )
            )
            env = {
                "HOME": str(root),
                "BOX_HEALTH_BOX_STATE": str(box_state),
                "BOX_HEALTH_GATE_STATE": str(gate_state),
                "BOX_HEALTH_STATUS_JSON": str(status_json),
                "BOX_HEALTH_MEMINFO": str(meminfo),
                "BOX_HEALTH_ROOT_DISK": str(root),
                "BOX_HEALTH_DATA_DISK": str(data_dir),
                "BOX_HEALTH_ROOT_RESTIC": str(root_restic),
            }
            fields = bh.collect_health(env=env, now=NOW, probe_fn=lambda *a, **kw: True)
            line = bh.format_line(fields)
            self.assertTrue(line.startswith(f"v1 t={NOW} proxy=ok reg=ok pypi=ok "))
            self.assertIn("ram=12 phone=up sip=yes gate=kill", line)
            self.assertIn(
                "mirror=2026-11-28 restic=2026-11-28 export=2026-11-22 drill=2026-11-27",
                line,
            )
            # No IP addresses or URLs in emitted line
            self.assertIsNone(re.search(r"\b\d+\.\d+\.\d+\.\d+\b", line))
            self.assertNotIn("://", line)

    def test_gate_states_and_marker_failures(self):
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            gate_state = root / "gate"
            gate_state.mkdir()
            (gate_state / "state.json").write_text("{}")
            self.assertEqual(bh.collect_gate(gate_state), "run")
            (gate_state / "PAUSE").touch()
            self.assertEqual(bh.collect_gate(gate_state), "pause")
            (gate_state / "KILL").touch()
            self.assertEqual(bh.collect_gate(gate_state), "kill")

        self.assertEqual(bh.parse_marker_date(None), "none")
        self.assertEqual(bh.parse_marker_date("FAIL 2026-11-28T02:30:00Z"), "fail")
        self.assertEqual(bh.parse_marker_date("SKIP 2026-11-28T02:30:00Z"), "none")
        self.assertEqual(bh.parse_marker_date("2026-11-28T03:20:00Z OK snapshots=7"), "2026-11-28")
        self.assertEqual(bh.parse_marker_date("2026-11-28T03:20:00Z FAIL err"), "fail")

    def test_phone_fallback_when_status_json_is_stale_or_missing(self):
        def fake_runner(cmd, timeout=15.0, env=None):
            if cmd[:2] == ["systemctl", "is-active"]:
                return 0, "active\n", ""
            if cmd[:2] == ["docker", "ps"]:
                return (
                    0,
                    "c1\tlivekit/sip:v1\tUp 1h\n"
                    "c2\tlivekit/livekit-server:v1\tUp 1h\n"
                    "c3\tasterisk:20\tUp 1h\n"
                    "c4\tredis:7\tUp 1h\n",
                    "",
                )
            if cmd[:2] == ["docker", "exec"]:
                return 0, "reg-1/sip:example   trunk   Unregistered\n", ""
            return 1, "", "unexpected"

        phone, sip = bh._phone_fallback(runner=fake_runner)
        self.assertEqual(phone, "up")
        self.assertEqual(sip, "no")

    def test_collect_network_with_local_http_server_and_oci_bearer(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_HEAD(self):
                if self.path == "/zen":
                    self.send_response(200)
                elif self.path == "/v2/reg/manifests/sha256:pin":
                    if self.headers.get("Authorization") == "Bearer tok":
                        self.send_response(200)
                    else:
                        port = self.server.server_port
                        self.send_response(401)
                        self.send_header(
                            "WWW-Authenticate",
                            f'Bearer realm="http://127.0.0.1:{port}/token",service="s",scope="pull"',
                        )
                elif self.path == "/pypi":
                    self.send_response(503)
                else:
                    self.send_response(404)
                self.end_headers()

            def do_GET(self):
                if self.path.startswith("/token"):
                    body = json.dumps({"token": "tok"}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_port}"
            probes = {
                "proxy": ("http", f"{base}/zen"),
                "ecr": ("oci", f"{base}/v2/reg/manifests/sha256:pin"),
                "ghcr": ("oci", f"{base}/v2/reg/manifests/sha256:pin"),
                "pypi": ("http", f"{base}/pypi"),
            }
            res = bh.collect_network(env={}, probes=probes)
            self.assertEqual(res, {"proxy": "ok", "reg": "ok", "pypi": "fail"})
        finally:
            srv.shutdown()
            srv.server_close()

    def test_parse_health_and_format_summary(self):
        line = (
            f"v1 t={NOW - 300} proxy=ok reg=ok pypi=fail disk=30 srv=1 ram=12 "
            "phone=up sip=yes gate=kill mirror=2026-11-28 restic=2026-11-28 "
            "export=2026-11-22 drill=none"
        )
        parsed = bh.parse_health(line)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["t"], NOW - 300)
        self.assertEqual(parsed["disk"], 30)
        self.assertEqual(parsed["srv"], 1)
        self.assertEqual(parsed["ram"], 12)
        self.assertEqual(parsed["gate"], "kill")

        summary = bh.format_health_summary(line, now_ts=NOW)
        self.assertIsNotNone(summary)
        self.assertIn("health 5m:", summary)
        self.assertIn("disk=30% srv=1% ram=12G", summary)
        self.assertIn("phone=up sip=yes gate=kill", summary)

        for bad in ("", "v2 t=1", "v1 proxy=ok", "v1 t=1 ip=1.2.3.4\nline2", "v1 t=abc"):
            self.assertIsNone(bh.parse_health(bad))
            self.assertIsNone(bh.format_health_summary(bad, now_ts=NOW))

    def test_publish_variable_patch_and_404_post_fallback(self):
        line = (
            f"v1 t={NOW} proxy=ok reg=ok pypi=ok disk=30 srv=1 ram=12 "
            "phone=up sip=yes gate=pause mirror=none restic=none export=none drill=none"
        )
        calls = []

        def fake_404_then_ok(cmd, timeout=30.0, env=None):
            calls.append((cmd, env))
            if "PATCH" in cmd:
                return 1, "", "HTTP 404: Not Found"
            return 0, "", ""

        rc = bh.publish_variable(
            line,
            repo="o/r",
            proxy="http://127.0.0.1:10809",
            dry_run=False,
            runner=fake_404_then_ok,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 2)
        self.assertIn("PATCH", calls[0][0])
        self.assertIn("POST", calls[1][0])
        self.assertEqual(calls[0][1]["HTTPS_PROXY"], "http://127.0.0.1:10809")

        with self.assertRaises(ValueError):
            bh.publish_variable("bad", repo="o/r", runner=fake_404_then_ok)

    def test_install_user_dry_run_and_timer_definition(self):
        res = subprocess.run(
            ["bash", str(PKG / "install_user.sh")],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("DRY-RUN", res.stdout)
        timer = (PKG / "roxira-box-health.timer").read_text(encoding="utf-8")
        self.assertIn("OnCalendar=*:0/10", timer)


if __name__ == "__main__":
    unittest.main()
