"""B1 (#965): runner dockerd proxy relay (scripts/ops/ci_box/12_root_runner_docker_proxy.sh).

The unit tests check the rendered units. The end-to-end test builds the real relay against a fresh
user + network namespace (the same shape as the rootlesskit netns) and a stand-in for the host
proxy, and is skipped where unprivileged user namespaces are not allowed.
"""

from __future__ import annotations

import http.server
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ops/ci_box/12_root_runner_docker_proxy.sh"
HELPER = ROOT / "scripts/ops/ci_box/jit_pool/docker_proxy_ns.sh"


def units() -> dict[str, str]:
    out = subprocess.run(
        ["bash", str(SCRIPT), "--print-units"], check=True, capture_output=True, text=True
    ).stdout
    parts: dict[str, str] = {}
    name = None
    for line in out.splitlines():
        if line.startswith("### "):
            name = line[4:]
            parts[name] = ""
        elif name:
            parts[name] += line + "\n"
    return parts


class UnitText(unittest.TestCase):
    def test_syntax(self) -> None:
        for f in (SCRIPT, HELPER):
            subprocess.run(["bash", "-n", str(f)], check=True)

    def test_idle_box_does_not_end_the_script(self) -> None:
        # With no job running, pgrep exits 1; under set -euo pipefail the old busy_jobs ended the script silently.
        fn = next(ln for ln in SCRIPT.read_text().splitlines() if ln.startswith("busy_jobs()"))
        prog = f"set -euo pipefail\n{fn}\npgrep() {{ return 1; }}\nn=\"$(busy_jobs)\"\necho \"n=$n\""
        r = subprocess.run(["bash", "-c", prog], capture_output=True, text=True)
        # BSD wc (macOS) pads the count with spaces; the box (GNU wc) does not. Compare without whitespace.
        self.assertEqual((r.returncode, "".join(r.stdout.split())), (0, "n=0"), r.stderr)

    def test_dockerd_uses_relay_for_every_registry(self) -> None:
        d = units()["docker.service.d/roxira-proxy.conf"]
        self.assertIn("Environment=HTTPS_PROXY=http://127.0.0.1:13128\n", d)
        self.assertIn("Environment=HTTP_PROXY=http://127.0.0.1:13128\n", d)
        # No registry bypass: public.ecr.aws was in an old NO_PROXY and is blocked direct.
        self.assertIn("Environment=NO_PROXY=localhost,127.0.0.1,::1\n", d)
        self.assertIn("Wants=roxira-docker-proxy-host.service roxira-docker-proxy-ns.service", d)

    def test_relay_is_private_and_bound_to_dockerd(self) -> None:
        u = units()
        host = u["roxira-docker-proxy-host.service"]
        self.assertIn("UNIX-LISTEN:%t/roxira-docker-proxy.sock,fork,mode=0600", host)
        self.assertIn("TCP:127.0.0.1:10809", host)
        ns = u["roxira-docker-proxy-ns.service"]
        for want in ("BindsTo=docker.service", "PartOf=docker.service", "After=docker.service"):
            self.assertIn(want, ns)
        self.assertIn("docker_proxy_ns.sh 13128 %t/roxira-docker-proxy.sock", ns)
        helper = HELPER.read_text()
        self.assertIn("nsenter -U --preserve-credentials -n -t", helper)
        self.assertNotRegex(helper, r"nsenter[^\n]*\s-m\b")
        self.assertIn("TCP-LISTEN:$PORT,bind=127.0.0.1", helper)


def _userns_ok() -> bool:
    if not (shutil.which("unshare") and shutil.which("nsenter") and shutil.which("socat") and shutil.which("ip")):
        return False
    r = subprocess.run(["unshare", "-Urn", "ip", "link", "set", "lo", "up"], capture_output=True)
    return r.returncode == 0


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Hello(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        body = b"via-relay"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a) -> None:  # quiet
        pass


@unittest.skipUnless(_userns_ok(), "unprivileged user namespaces or socat/ip not available")
class RelayEndToEnd(unittest.TestCase):
    def test_netns_reaches_only_the_proxy_through_the_relay(self) -> None:
        tmp = Path(tempfile.mkdtemp())
        procs: list[subprocess.Popen] = []
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Hello)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        upstream = srv.server_address[1]
        relay = _free_port()
        sock = tmp / "relay.sock"
        try:
            procs.append(subprocess.Popen(
                ["socat", f"UNIX-LISTEN:{sock},fork,mode=0600,unlink-early", f"TCP:127.0.0.1:{upstream}"]))
            netns = subprocess.Popen(["unshare", "-Urn", "sh", "-c", "ip link set lo up; exec sleep 60"])
            procs.append(netns)
            pidfile = tmp / "child_pid"
            pidfile.write_text(str(netns.pid))
            procs.append(subprocess.Popen(
                ["bash", str(HELPER), str(relay), str(sock)],
                env={**os.environ, "ROXIRA_CHILD_PID_FILE": str(pidfile), "XDG_RUNTIME_DIR": str(tmp)}))

            def inside(port: int) -> str:
                code = (
                    "import urllib.request,sys\n"
                    f"try: print(urllib.request.urlopen('http://127.0.0.1:{port}/', timeout=3).read().decode())\n"
                    "except Exception as e: print('ERR', type(e).__name__)\n"
                )
                return subprocess.run(
                    ["nsenter", "-U", "--preserve-credentials", "-n", "-t", str(netns.pid),
                     "python3", "-c", code], capture_output=True, text=True, timeout=10).stdout.strip()

            got = ""
            for _ in range(50):
                got = inside(relay)
                if got == "via-relay":
                    break
                time.sleep(0.1)
            self.assertEqual(got, "via-relay")
            # The host loopback service itself stays unreachable from the netns.
            self.assertTrue(inside(upstream).startswith("ERR"))
        finally:
            for p in procs:
                p.kill()
                p.wait()
            srv.shutdown()
            srv.server_close()
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
