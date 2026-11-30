#!/usr/bin/env python3
"""Proxy v2 for roxira-ci: build a sing-box config from the box's current Xray client config.

Design (same as the main hub's Mac, 2026-11-29): a urltest group over [primary, hysteria2] so a
dead upstream fails over in about a minute instead of taking the box offline for days.
  primary   = the box's existing Xray proxy outbound, converted (vless/vmess/trojan/shadowsocks)
  hysteria2 = salamander obfs + port hopping, no up/down Mbps (BBR), from a root-only JSON file
  dns       = remote DoH with detour = the group; local UDP for the direct suffixes; ipv4_only
  route     = sniff; private IPs direct; direct suffixes direct; final = the group
  inbounds  = mixed (HTTP+SOCKS) on 127.0.0.1 for the HTTP and SOCKS ports the box uses, plus one
              probe port per outbound so health checks can test each path on its own
  clash_api = 127.0.0.1 only, with a random secret (status: which outbound is active)

Commands (nothing ever prints an address, port of a server, password, UUID or key):
  describe --xray FILE                  structure of the current Xray config
  build --xray FILE --hy2 FILE --direct-suffixes FILE --out FILE [--http-port N --socks-port N
        --probe-ports N,N --api-port N --group NAME]
  status --config FILE                  active outbound of the group and last delays (tags only)
The direct-suffix list lives in a local file, never in git.
"""
from __future__ import annotations

import argparse
import grp
import json
import os
import secrets
import sys
import tempfile
import urllib.request

GROUP = "auto"
PRIMARY = "primary"
HY2 = "hy2"
HY2_KEYS = ("server", "server_ports", "hop_interval", "password", "obfs", "tls")
TEST_URL = "https://www.gstatic.com/generate_204"
DNS_SERVER = "1.1.1.1"  # public resolver of the design; not one of ours


class ConvertError(SystemExit):
    pass


def _dns_class(s) -> str:
    """A DNS server as a class only (doh/dot/udp/tcp/local/other), never its address."""
    if isinstance(s, dict):
        tag = s.get("tag", "")
        kind = s.get("type") or _dns_class(s.get("address", ""))
        via = f" via {s['detour']}" if s.get("detour") else ""
        return f"{tag + ': ' if tag and tag != kind else ''}{kind}{via}"
    s = str(s)
    for pre, k in (("https", "doh"), ("h2c", "doh"), ("quic", "doq"), ("tls", "dot"), ("tcp", "tcp"),
                   ("localhost", "local"), ("fakedns", "fakedns")):
        if s.startswith(pre):
            return k
    return "udp" if s else "other"


def unsupported(xray: dict) -> list[str]:
    """Xray features the converter cannot carry over; build refuses when this is not empty."""
    out = []
    proxies = [o for o in xray.get("outbounds", []) if o.get("protocol") not in ("freedom", "blackhole", "dns", None)]
    if len(proxies) > 1:
        out.append(f"{len(proxies)} proxy outbounds (only one is converted)")
    if (xray.get("routing") or {}).get("balancers"):
        out.append("routing balancers")
    for o in xray.get("outbounds", []):
        st = o.get("streamSettings") or {}
        if (st.get("sockopt") or {}).get("dialerProxy"):
            out.append(f"sockopt.dialerProxy on {o.get('protocol')}")
        if (o.get("mux") or {}).get("enabled"):
            out.append(f"mux on {o.get('protocol')}")
        if o.get("protocol") == "freedom" and (o.get("settings") or {}).get("fragment"):
            out.append("freedom fragment")
    if proxies and proxies[0].get("protocol") == "vless":
        try:
            enc = _server(proxies[0])[1].get("encryption", "none")
        except SystemExit:
            enc = "none"
        if enc not in ("none", "", None):
            out.append("vless encryption is not none")
    return out


def _first_proxy_outbound(xray: dict) -> dict:
    for ob in xray.get("outbounds", []):
        if ob.get("protocol") not in ("freedom", "blackhole", "dns", None):
            return ob
    raise ConvertError("xray config has no proxy outbound")


def _server(ob: dict) -> tuple[dict, dict]:
    """Return (server entry, user entry) for vnext- or servers-style Xray settings."""
    s = ob.get("settings", {})
    if s.get("vnext"):
        v = s["vnext"][0]
        return v, (v.get("users") or [{}])[0]
    if s.get("servers"):
        v = s["servers"][0]
        return v, v
    if s.get("address"):
        return s, s
    raise ConvertError("xray outbound has no server")


def _tls(st: dict) -> dict | None:
    sec = st.get("security", "none")
    if sec == "tls":
        t = st.get("tlsSettings", {})
        out: dict = {"enabled": True}
        if t.get("serverName"):
            out["server_name"] = t["serverName"]
        if t.get("alpn"):
            out["alpn"] = list(t["alpn"])
        if t.get("allowInsecure"):
            out["insecure"] = True
        if t.get("fingerprint"):
            out["utls"] = {"enabled": True, "fingerprint": t["fingerprint"]}
        return out
    if sec == "reality":
        r = st.get("realitySettings", {})
        if not r.get("publicKey"):
            raise ConvertError("reality outbound without publicKey")
        return {"enabled": True, "server_name": r.get("serverName", ""),
                "utls": {"enabled": True, "fingerprint": r.get("fingerprint") or "chrome"},
                "reality": {"enabled": True, "public_key": r["publicKey"], "short_id": r.get("shortId", "")}}
    if sec in ("none", "", None):
        return None
    raise ConvertError(f"unsupported xray security: {sec}")


def _transport(st: dict) -> dict | None:
    net = st.get("network", "tcp") or "tcp"
    if net in ("tcp", "raw"):
        hdr = (st.get("tcpSettings") or st.get("rawSettings") or {}).get("header", {})
        if hdr.get("type", "none") != "none":
            raise ConvertError("xray tcp http header obfuscation has no sing-box equivalent")
        return None
    if net == "ws":
        w = st.get("wsSettings", {})
        out = {"type": "ws", "path": w.get("path", "/")}
        host = w.get("host") or (w.get("headers") or {}).get("Host")
        if host:
            out["headers"] = {"Host": host}
        return out
    if net == "grpc":
        return {"type": "grpc", "service_name": st.get("grpcSettings", {}).get("serviceName", "")}
    if net == "httpupgrade":
        h = st.get("httpupgradeSettings", {})
        out = {"type": "httpupgrade", "path": h.get("path", "/")}
        if h.get("host"):
            out["host"] = h["host"]
        return out
    raise ConvertError(f"xray transport {net} has no sing-box equivalent")


def convert_primary(xray: dict) -> dict:
    bad = unsupported(xray)
    if bad:
        raise ConvertError("cannot convert safely: " + "; ".join(bad))
    ob = _first_proxy_outbound(xray)
    proto = ob["protocol"]
    srv, user = _server(ob)
    st = ob.get("streamSettings", {}) or {}
    out: dict = {"type": {"shadowsocks": "shadowsocks"}.get(proto, proto), "tag": PRIMARY,
                 "server": srv["address"], "server_port": int(srv["port"])}
    if proto == "vless":
        out["uuid"] = user["id"]
        if user.get("flow"):
            out["flow"] = user["flow"]
        out["packet_encoding"] = "xudp"
    elif proto == "vmess":
        out["uuid"] = user["id"]
        out["security"] = user.get("security", "auto")
        out["alter_id"] = int(user.get("alterId", 0) or 0)
    elif proto == "trojan":
        out["password"] = user["password"]
    elif proto == "shadowsocks":
        out["method"] = srv["method"]
        out["password"] = srv["password"]
    else:
        raise ConvertError(f"unsupported xray protocol: {proto}")
    if proto != "shadowsocks":
        tls = _tls(st)
        if proto == "trojan" and tls is None:
            tls = {"enabled": True}
        if tls:
            out["tls"] = tls
        tr = _transport(st)
        if tr:
            out["transport"] = tr
    return out


def hysteria2(h: dict) -> dict:
    missing = [k for k in HY2_KEYS if k not in h]
    if missing:
        raise ConvertError(f"hy2 json lacks keys: {','.join(missing)}")
    out = {"type": "hysteria2", "tag": HY2}
    out.update({k: h[k] for k in HY2_KEYS})
    for k in ("up_mbps", "down_mbps"):
        out.pop(k, None)  # BBR, as on the Mac
    return out


def read_suffixes(path: str) -> list[str]:
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            s = line.split("#", 1)[0].strip()
            if s:
                out.append(s if s.startswith(".") else "." + s)
    if not out:
        raise ConvertError("direct-suffix file is empty")
    return out


def build(xray: dict, hy2: dict, suffixes: list[str], http_port: int, socks_port: int,
          probe_ports: tuple[int, int], api_port: int, api_secret: str) -> dict:
    inbounds = [
        {"type": "mixed", "tag": "in-http", "listen": "127.0.0.1", "listen_port": http_port},
        {"type": "mixed", "tag": "in-socks", "listen": "127.0.0.1", "listen_port": socks_port},
        {"type": "mixed", "tag": "probe-primary", "listen": "127.0.0.1", "listen_port": probe_ports[0]},
        {"type": "mixed", "tag": "probe-hy2", "listen": "127.0.0.1", "listen_port": probe_ports[1]},
    ]
    return {
        "log": {"level": "warn", "timestamp": True},
        "dns": {
            "servers": [
                {"type": "https", "tag": "remote", "server": DNS_SERVER, "detour": GROUP},
                {"type": "udp", "tag": "local", "server": DNS_SERVER},
            ],
            "rules": [{"domain_suffix": suffixes, "server": "local"}],
            "strategy": "ipv4_only",
            "final": "remote",
        },
        "inbounds": inbounds,
        "outbounds": [
            {"type": "urltest", "tag": GROUP, "outbounds": [PRIMARY, HY2], "url": TEST_URL,
             "interval": "1m", "tolerance": 150, "interrupt_exist_connections": True},
            convert_primary(xray),
            hysteria2(hy2),
            {"type": "direct", "tag": "direct"},
        ],
        "route": {
            "rules": [
                {"action": "sniff"},
                {"inbound": ["probe-primary"], "outbound": PRIMARY},
                {"inbound": ["probe-hy2"], "outbound": HY2},
                {"ip_is_private": True, "outbound": "direct"},
                {"domain_suffix": suffixes, "outbound": "direct"},
            ],
            "final": GROUP,
            "default_domain_resolver": "local",
        },
        "experimental": {"clash_api": {"external_controller": f"127.0.0.1:{api_port}", "secret": api_secret}},
    }


def shape(cfg: dict) -> list[str]:
    """Structure only: tags, types, transports, ports of local inbounds. No server data."""
    lines = []
    for ib in cfg.get("inbounds", []):
        if "protocol" in ib:  # xray
            lines.append(f"inbound  {ib.get('tag', '?')}: {ib['protocol']} on {ib.get('listen', '?')}:{ib.get('port')}")
        else:
            lines.append(f"inbound  {ib['tag']}: {ib['type']} on {ib['listen']}:{ib['listen_port']}")
    for ob in cfg.get("outbounds", []):
        if "protocol" in ob:  # xray
            st = ob.get("streamSettings", {}) or {}
            lines.append(f"outbound {ob.get('tag', '?')}: {ob['protocol']}"
                         f" net={st.get('network', '-')} security={st.get('security', '-')}")
        else:
            extra = []
            if ob.get("tls", {}).get("reality"):
                extra.append("reality")
            elif ob.get("tls"):
                extra.append("tls")
            if ob.get("transport"):
                extra.append(ob["transport"]["type"])
            if ob["type"] == "hysteria2":
                extra.append(f"obfs={ob.get('obfs', {}).get('type', '-')}")
                extra.append(f"hop_ports={'yes' if ob.get('server_ports') else 'no'}")
                extra.append(f"bandwidth={'set' if 'up_mbps' in ob or 'down_mbps' in ob else 'BBR'}")
            if ob["type"] == "urltest":
                extra.append("over " + ",".join(ob["outbounds"]))
            lines.append(f"outbound {ob['tag']}: {ob['type']} {' '.join(extra)}".rstrip())
    dns = cfg.get("dns", {})
    if "servers" in dns:
        for s in dns["servers"]:
            lines.append(f"dns      {_dns_class(s)}")
        if dns.get("strategy") or dns.get("queryStrategy"):
            lines.append(f"dns      strategy: {dns.get('strategy') or dns.get('queryStrategy')}")
    elif dns:
        lines.append(f"dns      keys: {','.join(sorted(dns))}")
    else:
        lines.append("dns      (none: system resolver)")
    for w in (unsupported(cfg) if any("protocol" in o for o in cfg.get("outbounds", [])) else []):
        lines.append(f"WARN     {w}")
    r = cfg.get("route") or cfg.get("routing") or {}
    if r:
        lines.append(f"route    rules={len(r.get('rules', []))} final={r.get('final', '-')}")
    return lines


def write_private(path: str, data: dict, group: str | None) -> None:
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".sb-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1)
            f.write("\n")
        os.chmod(tmp, 0o640)
        if group and os.geteuid() == 0:
            os.chown(tmp, 0, grp.getgrnam(group).gr_gid)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def status(cfg_path: str) -> int:
    cfg = json.load(open(cfg_path, encoding="utf-8"))
    api = cfg["experimental"]["clash_api"]
    req = urllib.request.Request(f"http://{api['external_controller']}/proxies",
                                 headers={"Authorization": f"Bearer {api['secret']}"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    data = json.load(opener.open(req, timeout=5))["proxies"]
    g = data.get(GROUP, {})
    print(f"group {GROUP}: now={g.get('now', '?')}")
    for tag in (PRIMARY, HY2):
        hist = data.get(tag, {}).get("history") or []
        last = hist[-1]["delay"] if hist else None
        print(f"  {tag}: last_delay_ms={last if last else 'fail/none'}")
    return 0


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("describe")
    d.add_argument("--xray", required=True)
    b = sub.add_parser("build")
    b.add_argument("--xray", required=True)
    b.add_argument("--hy2", required=True)
    b.add_argument("--direct-suffixes", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--http-port", type=int, default=10809)
    b.add_argument("--socks-port", type=int, default=10808)
    b.add_argument("--probe-ports", default="10820,10821")
    b.add_argument("--api-port", type=int, default=9095)
    b.add_argument("--group", default=None, help="group that may read the output (e.g. xray)")
    s = sub.add_parser("status")
    s.add_argument("--config", required=True)
    a = ap.parse_args(argv)

    if a.cmd == "describe":
        for line in shape(json.load(open(a.xray, encoding="utf-8"))):
            print(line)
        return 0
    if a.cmd == "status":
        return status(a.config)
    try:
        hy2 = json.load(open(a.hy2, encoding="utf-8"))
    except json.JSONDecodeError:
        raise ConvertError("hy2 file is not valid JSON (paste it again)")
    probes = tuple(int(x) for x in a.probe_ports.split(","))
    if len(probes) != 2:
        raise ConvertError("--probe-ports needs two ports")
    cfg = build(json.load(open(a.xray, encoding="utf-8")), hy2, read_suffixes(a.direct_suffixes),
                a.http_port, a.socks_port, probes, a.api_port, secrets.token_urlsafe(24))
    write_private(a.out, cfg, a.group)
    for line in shape(cfg):
        print(line)
    print(f"wrote {a.out} (mode 0640{', group ' + a.group if a.group else ''})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
