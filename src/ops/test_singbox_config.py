"""Proxy v2 (scripts/ops/ci_box/proxy): Xray -> sing-box urltest config generator and its units.

Fixtures use placeholder hosts and fake keys only. `sing-box check` runs when a sing-box binary is
on PATH or in SING_BOX_BIN; otherwise that test is skipped.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DIR = ROOT / "scripts/ops/ci_box/proxy"
sbc = None


UUID = "00000000-0000-4000-8000-0000000000aa"
PBK = "Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm8"
HOST = "upstream.example.invalid"
HY2 = {"server": "hy.example.invalid", "server_ports": ["20000:30000"], "hop_interval": "30s",
       "password": "hy2-fake-password", "obfs": {"type": "salamander", "password": "obfs-fake"},
       "tls": {"enabled": True, "server_name": "hy.example.invalid"}}


def _xray(ob: dict) -> dict:
    return {"inbounds": [{"tag": "http", "listen": "127.0.0.1", "port": 10809, "protocol": "http"}],
            "outbounds": [ob, {"protocol": "freedom", "tag": "direct"}],
            "dns": {"servers": ["https://1.1.1.1/dns-query"]}}


VLESS_REALITY: dict = {}
VMESS_WS: dict = {}
TROJAN_GRPC: dict = {}
SS: dict = {}


def setUpModule():
    global sbc, VLESS_REALITY, VMESS_WS, TROJAN_GRPC, SS
    spec = importlib.util.spec_from_file_location("singbox_config", DIR / "singbox_config.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    sbc = mod
    VLESS_REALITY = _xray({"protocol": "vless", "tag": "proxy",
                           "settings": {"vnext": [{"address": HOST, "port": 443, "users": [
                               {"id": UUID, "encryption": "none", "flow": "xtls-rprx-vision"}]}]},
                           "streamSettings": {"network": "tcp", "security": "reality", "realitySettings": {
                               "serverName": "sni.example.invalid", "fingerprint": "chrome", "publicKey": PBK,
                               "shortId": "ab12"}}})
    VMESS_WS = _xray({"protocol": "vmess", "settings": {"vnext": [{"address": HOST, "port": 8443, "users": [
                          {"id": UUID, "alterId": 0, "security": "auto"}]}]},
                      "streamSettings": {"network": "ws", "security": "tls",
                                         "tlsSettings": {"serverName": HOST, "fingerprint": "chrome"},
                                         "wsSettings": {"path": "/p", "headers": {"Host": HOST}}}})
    TROJAN_GRPC = _xray({"protocol": "trojan", "settings": {"servers": [{"address": HOST, "port": 443,
                                                                         "password": "trojan-fake"}]},
                         "streamSettings": {"network": "grpc", "security": "tls",
                                            "tlsSettings": {"serverName": HOST},
                                            "grpcSettings": {"serviceName": "svc"}}})
    SS = _xray({"protocol": "shadowsocks", "settings": {"servers": [
        {"address": HOST, "port": 8388, "method": "aes-128-gcm", "password": "fake" + "-ss-pass"}]}})


def built(x: dict | None = None) -> dict:
    return sbc.build(VLESS_REALITY if x is None else x, dict(HY2), [".example-local"], 10809, 10808, (10820, 10821), 9095, "s3cret-fake")


class Convert(unittest.TestCase):
    def test_vless_reality(self) -> None:
        p = sbc.convert_primary(VLESS_REALITY)
        self.assertEqual((p["type"], p["uuid"], p["flow"], p["server_port"]), ("vless", UUID, "xtls-rprx-vision", 443))
        self.assertEqual(p["tls"]["reality"], {"enabled": True, "public_key": PBK, "short_id": "ab12"})
        self.assertTrue(p["tls"]["utls"]["enabled"])
        self.assertNotIn("transport", p)

    def test_vmess_ws_tls(self) -> None:
        p = sbc.convert_primary(VMESS_WS)
        self.assertEqual(p["transport"], {"type": "ws", "path": "/p", "headers": {"Host": HOST}})
        self.assertEqual(p["tls"]["server_name"], HOST)

    def test_trojan_grpc_and_ss(self) -> None:
        t = sbc.convert_primary(TROJAN_GRPC)
        self.assertEqual((t["password"], t["transport"]["service_name"]), ("trojan-fake", "svc"))
        s = sbc.convert_primary(SS)
        self.assertEqual(s["method"], "aes-128-gcm")
        self.assertNotIn("tls", s)

    def test_unsupported_transport_is_refused(self) -> None:
        bad = json.loads(json.dumps(VLESS_REALITY))
        bad["outbounds"][0]["streamSettings"]["network"] = "xhttp"
        with self.assertRaises(SystemExit):
            sbc.convert_primary(bad)

    def test_hy2_requires_keys_and_drops_bandwidth(self) -> None:
        with self.assertRaises(SystemExit):
            sbc.hysteria2({"server": "x"})
        h = sbc.hysteria2({**HY2, "up_mbps": 10, "down_mbps": 50})
        self.assertNotIn("up_mbps", h)
        self.assertNotIn("down_mbps", h)


class Design(unittest.TestCase):
    def test_group_dns_route(self) -> None:
        c = built()
        g = c["outbounds"][0]
        self.assertEqual((g["type"], g["outbounds"], g["interval"], g["tolerance"]), ("urltest", ["primary", "hy2"], "1m", 150))
        self.assertEqual(c["route"]["final"], "auto")
        self.assertEqual(c["route"]["default_domain_resolver"], "local")
        self.assertIn({"ip_is_private": True, "outbound": "direct"}, c["route"]["rules"])
        self.assertEqual(c["dns"]["strategy"], "ipv4_only")
        remote = [s for s in c["dns"]["servers"] if s["tag"] == "remote"][0]
        self.assertEqual((remote["type"], remote["detour"]), ("https", "auto"))
        self.assertEqual(c["log"]["level"], "warn")

    def test_everything_local_listens_on_loopback_only(self) -> None:
        c = built()
        self.assertEqual({i["listen"] for i in c["inbounds"]}, {"127.0.0.1"})
        self.assertEqual({i["listen_port"] for i in c["inbounds"]}, {10809, 10808, 10820, 10821})
        self.assertTrue(c["experimental"]["clash_api"]["external_controller"].startswith("127.0.0.1:"))
        self.assertTrue(c["experimental"]["clash_api"]["secret"])


class NoSecretsPrinted(unittest.TestCase):
    def test_describe_and_build_print_structure_only(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            t = Path(td)
            (t / "x.json").write_text(json.dumps(VLESS_REALITY))
            (t / "h.json").write_text(json.dumps(HY2))
            (t / "s.txt").write_text("example-local\n")
            gen = str(DIR / "singbox_config.py")
            out = subprocess.run(["python3", gen, "describe", "--xray", str(t / "x.json")],
                                 check=True, capture_output=True, text=True).stdout
            out += subprocess.run(["python3", gen, "build", "--xray", str(t / "x.json"), "--hy2", str(t / "h.json"),
                                   "--direct-suffixes", str(t / "s.txt"), "--out", str(t / "o.json")],
                                  check=True, capture_output=True, text=True).stdout
            for secret in (UUID, PBK, HOST, "hy.example.invalid", "hy2-fake-password", "obfs-fake", "1.1.1.1"):
                self.assertNotIn(secret, out)
            self.assertIn("outbound primary: vless reality", out)
            self.assertIn("bandwidth=BBR", out)
            self.assertEqual((t / "o.json").stat().st_mode & 0o777, 0o640)

    @unittest.skipUnless(os.environ.get("SING_BOX_BIN") or shutil.which("sing-box"), "no sing-box binary")
    def test_sing_box_accepts_each_conversion(self) -> None:
        sb = os.environ.get("SING_BOX_BIN") or shutil.which("sing-box")
        for x in (VLESS_REALITY, VMESS_WS, TROJAN_GRPC, SS):
            with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
                json.dump(built(x), f)
            try:
                r = subprocess.run([sb, "check", "-c", f.name], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, r.stderr[-400:])
            finally:
                os.unlink(f.name)


class Hardening(unittest.TestCase):
    def test_dns_addresses_never_printed(self) -> None:
        x = json.loads(json.dumps(VLESS_REALITY))
        x["dns"] = {"servers": ["8.8.4.4", {"address": "9.9.9.9", "port": 53}, "https://1.0.0.1/dns-query",
                                "tcp://8.8.8.8", "localhost"], "queryStrategy": "UseIPv4"}
        out = "\n".join(sbc.shape(x))
        for addr in ("8.8.4.4", "9.9.9.9", "1.0.0.1", "8.8.8.8"):
            self.assertNotIn(addr, out)
        self.assertIn("doh", out)

    def test_features_that_cannot_be_converted_are_refused(self) -> None:
        cases = []
        two = json.loads(json.dumps(VLESS_REALITY)); two["outbounds"].insert(1, json.loads(json.dumps(VMESS_WS["outbounds"][0]))); cases.append(two)
        dp = json.loads(json.dumps(VLESS_REALITY)); dp["outbounds"][0]["streamSettings"]["sockopt"] = {"dialerProxy": "frag"}; cases.append(dp)
        mux = json.loads(json.dumps(VLESS_REALITY)); mux["outbounds"][0]["mux"] = {"enabled": True}; cases.append(mux)
        enc = json.loads(json.dumps(VLESS_REALITY)); enc["outbounds"][0]["settings"]["vnext"][0]["users"][0]["encryption"] = "mlkem768x25519plus"; cases.append(enc)
        bal = json.loads(json.dumps(VLESS_REALITY)); bal["routing"] = {"balancers": [{"tag": "b"}]}; cases.append(bal)
        for c in cases:
            self.assertTrue(sbc.unsupported(c))
            with self.assertRaises(SystemExit):
                sbc.convert_primary(c)
            self.assertTrue(any(ln.startswith("WARN") for ln in sbc.shape(c)))
        self.assertEqual(sbc.unsupported(VLESS_REALITY), [])


class Units(unittest.TestCase):
    def test_same_user_as_xray_and_conflicts_only_on_final(self) -> None:
        final = (DIR / "roxira-singbox.service").read_text()
        test = (DIR / "roxira-singbox-test.service").read_text()
        for u in (final, test):
            self.assertIn("User=xray\n", u)
            self.assertIn("NoNewPrivileges=true", u)
        self.assertIn("Conflicts=xray.service", final)
        self.assertIn("Restart=always", final)
        self.assertNotIn("Conflicts=", test)
        self.assertIn("sing-box-test.json", test)

    def test_installer_syntax_and_no_deletes(self) -> None:
        sh = DIR / "install_proxy_v2.sh"
        subprocess.run(["bash", "-n", str(sh)], check=True)
        text = sh.read_text()
        self.assertNotRegex(text, r"\brm -[a-z]*r[a-z]* /etc|\bapt(-get)? (remove|purge)|/etc/xray[^ ]* *>")
        self.assertIn("systemctl disable xray.service", text)

    def test_no_real_direct_suffix_in_git(self) -> None:
        ex = (DIR / "direct-suffixes.example").read_text().split("\n")
        self.assertEqual([ln for ln in ex if ln and not ln.startswith("#")], [".example.invalid"])


if __name__ == "__main__":
    unittest.main()
