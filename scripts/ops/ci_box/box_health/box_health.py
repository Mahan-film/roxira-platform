#!/usr/bin/env python3
"""One-line machine-readable box health reporter and parser (B5, #1555). Stdlib only, no LLM.

Publishes repo variable `CI_BOX_HEALTH` every 10 minutes as one short line:
  v1 t=<unix> proxy=<ok|fail|unknown> reg=<ok|fail|unknown> pypi=<ok|fail|unknown>
     disk=<pct|unknown> srv=<pct|unknown> ram=<gib|unknown>
     phone=<up|down|unknown> sip=<yes|no|unknown> gate=<kill|pause|run|unknown>
     mirror=<date|fail|none|unknown> restic=<date|fail|none|unknown>
     export=<date|fail|none|unknown> drill=<date|fail|none|unknown>

Privacy/security: never emits IP addresses, URLs, hostnames, env values, or secrets.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = "Mahan-film/roxira-platform"
VAR_NAME = "CI_BOX_HEALTH"
PROBE_TIMEOUT_S = 10.0
STATUS_MAX_AGE_S = 1200
USER_AGENT = "roxira-box-health/1.0"
OCI_ACCEPT = (
    "application/vnd.oci.image.index.v1+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)
DEFAULT_PROBES = {
    "proxy": ("http", "https://api.github.com/zen"),
    "ecr": (
        "oci",
        "https://public.ecr.aws/v2/docker/library/ubuntu/manifests/"
        "sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289",
    ),
    "ghcr": (
        "oci",
        "https://ghcr.io/v2/open-feature/flagd/manifests/"
        "sha256:a1b6de22ef4f8a4f10af2f9d0009ccef946d707d4211db342f0f2422778b764a",
    ),
    "pypi": ("http", "https://pypi.org/simple/pytest/"),
}

DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$")
SAFE_VAL_RE = re.compile(r"^[A-Za-z0-9_.:-]+$")
FIELD_PATTERNS: dict[str, re.Pattern[str]] = {
    "t": re.compile(r"^\d+$"),
    "proxy": re.compile(r"^(ok|fail|unknown)$"),
    "reg": re.compile(r"^(ok|fail|unknown)$"),
    "pypi": re.compile(r"^(ok|fail|unknown)$"),
    "disk": re.compile(r"^(\d+|unknown)$"),
    "srv": re.compile(r"^(\d+|unknown)$"),
    "ram": re.compile(r"^(\d+|unknown)$"),
    "phone": re.compile(r"^(up|down|unknown)$"),
    "sip": re.compile(r"^(yes|no|unknown)$"),
    "gate": re.compile(r"^(kill|pause|run|unknown)$"),
    "mirror": re.compile(r"^(\d{4}-\d{2}-\d{2}|fail|none|unknown)$"),
    "restic": re.compile(r"^(\d{4}-\d{2}-\d{2}|fail|none|unknown)$"),
    "export": re.compile(r"^(\d{4}-\d{2}-\d{2}|fail|none|unknown)$"),
    "drill": re.compile(r"^(\d{4}-\d{2}-\d{2}|fail|none|unknown)$"),
}
FIELD_ORDER = tuple(FIELD_PATTERNS.keys())
REG_WORDS = r"Unregistered|Registered|Rejected|Failed|Stopped|Retry Wait"


# --------------------------------------------------------------------------- helpers


def _run(cmd: list[str], timeout: float = 15.0, env: dict | None = None) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env={**os.environ, **(env or {})},
        )
        return res.returncode, res.stdout, res.stderr
    except FileNotFoundError:
        return 127, "", "not found"
    except subprocess.TimeoutExpired:
        return 124, "", "timeout"
    except OSError as exc:
        return 126, "", type(exc).__name__


def _read_text(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _host_bypassed(host: str, no_proxy: str) -> bool:
    h = host.split(":", 1)[0].strip("[]").lower()
    if not h or not no_proxy:
        return False
    for raw in no_proxy.split(","):
        pat = raw.strip().lower().lstrip(".")
        if pat and (pat == "*" or h == pat or h.endswith("." + pat)):
            return True
    return False


def _resolve_proxies(url: str, proxy: str, env: dict[str, str]) -> dict[str, str]:
    no_proxy = env.get("no_proxy") or env.get("NO_PROXY") or ""
    host = urllib.parse.urlsplit(url).hostname or ""
    if host and _host_bypassed(host, no_proxy):
        return {}
    explicit = proxy.strip()
    if explicit:
        return {"http": explicit, "https": explicit}
    proxies: dict[str, str] = {}
    for scheme in ("http", "https"):
        val = (env.get(f"{scheme}_proxy") or env.get(f"{scheme.upper()}_PROXY") or "").strip()
        if val:
            proxies[scheme] = val
    return proxies


def _opener_for(url: str, proxy: str, env: dict[str, str]):
    return urllib.request.build_opener(
        urllib.request.ProxyHandler(_resolve_proxies(url, proxy, env))
    )


def _parse_bearer_challenge(header: str) -> tuple[str, dict[str, str]] | None:
    if not header or not header.lstrip().lower().startswith("bearer "):
        return None
    params = dict(re.findall(r'([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"', header))
    realm = params.get("realm", "").strip()
    parsed = urllib.parse.urlsplit(realm)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    q = {k: v for k, v in params.items() if k in ("service", "scope") and v}
    return realm, q


def probe_http_head(
    kind: str,
    url: str,
    proxy: str = "",
    timeout: float = PROBE_TIMEOUT_S,
    env: dict[str, str] | None = None,
) -> bool:
    """Return True if HEAD returns 2xx (handling OCI 401 anonymous Bearer challenge)."""
    src_env = dict(os.environ if env is None else env)
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    deadline = time.monotonic() + max(float(timeout), 0.1)

    def left() -> float:
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("timeout")
        return rem

    def do_head(extra: dict[str, str] | None = None) -> int:
        headers = {"User-Agent": USER_AGENT}
        if kind == "oci":
            headers["Accept"] = OCI_ACCEPT
        if extra:
            headers.update(extra)
        req = urllib.request.Request(url, method="HEAD", headers=headers)
        with _opener_for(url, proxy, src_env).open(req, timeout=left()) as resp:
            return int(resp.status)

    try:
        return 200 <= do_head() < 300
    except urllib.error.HTTPError as exc:
        if kind != "oci" or exc.code != 401:
            return False
        hdr = exc.headers.get("WWW-Authenticate", "") if exc.headers else ""
        challenge = _parse_bearer_challenge(hdr)
        if not challenge:
            return False
        realm, params = challenge
        qs = urllib.parse.urlencode(params)
        tok_url = f"{realm}{'&' if '?' in realm else '?'}{qs}" if qs else realm
        try:
            tok_req = urllib.request.Request(tok_url, headers={"User-Agent": USER_AGENT})
            with _opener_for(tok_url, proxy, src_env).open(tok_req, timeout=left()) as resp:
                data = json.loads(resp.read(65536).decode("utf-8"))
            tok = (data or {}).get("token") or (data or {}).get("access_token")
            if not isinstance(tok, str) or not tok:
                return False
            return 200 <= do_head({"Authorization": f"Bearer {tok}"}) < 300
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            return False
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return False


# --------------------------------------------------------------------------- collectors


def collect_network(
    env: dict[str, str],
    probe_fn=probe_http_head,
    probes: dict[str, tuple[str, str]] | None = None,
) -> dict[str, str]:
    targets = probes or DEFAULT_PROBES
    proxy = (env.get("BOX_HEALTH_PROXY") or "").strip()
    timeout = float(env.get("BOX_HEALTH_TIMEOUT_S") or PROBE_TIMEOUT_S)
    results: dict[str, bool] = {}
    with ThreadPoolExecutor(max_workers=min(4, max(1, len(targets)))) as pool:
        futs = {
            k: pool.submit(probe_fn, kind, url, proxy=proxy, timeout=timeout, env=env)
            for k, (kind, url) in targets.items()
        }
        for k, fut in futs.items():
            try:
                results[k] = bool(fut.result())
            except Exception:
                results[k] = False
    return {
        "proxy": "ok" if results.get("proxy") else "fail",
        "reg": "ok" if (results.get("ecr") and results.get("ghcr")) else "fail",
        "pypi": "ok" if results.get("pypi") else "fail",
    }


def disk_used_pct(path: str) -> str:
    try:
        u = shutil.disk_usage(path)
    except OSError:
        return "unknown"
    if not u.total:
        return "unknown"
    return str(round(100.0 * u.used / u.total))


def parse_ram_avail_gib(meminfo_text: str | None) -> str:
    if not meminfo_text:
        return "unknown"
    for line in meminfo_text.splitlines():
        m = re.match(r"MemAvailable:\s+(\d+)\s*kB", line)
        if m:
            avail_kb = int(m.group(1))
            return str(avail_kb // (1024 * 1024))
    return "unknown"


def collect_gate(state_dir: Path, config_path: Path | None = None) -> str:
    if (state_dir / "KILL").exists():
        return "kill"
    if (state_dir / "PAUSE").exists():
        return "pause"
    if (state_dir / "state.json").exists() or (config_path and config_path.exists()):
        return "run"
    return "unknown"


def parse_marker_date(text: str | None) -> str:
    """Parse '<OK|FAIL|SKIP> <ISO>' or '<ISO> <OK|FAIL>' into YYYY-MM-DD|fail|none|unknown."""
    if text is None:
        return "none"
    tokens = text.strip().split()
    if not tokens:
        return "unknown"
    head = tokens[0].upper()
    if head in ("OK", "FAIL", "SKIP"):
        if head == "FAIL":
            return "fail"
        if head == "SKIP":
            return "none"
        if len(tokens) >= 2:
            m = DATE_RE.match(tokens[1])
            if m:
                return m.group(1)
        return "unknown"
    if len(tokens) >= 2:
        status = tokens[1].upper()
        if status == "FAIL":
            return "fail"
        if status == "OK":
            m = DATE_RE.match(tokens[0])
            if m:
                return m.group(1)
    return "unknown"


def collect_restic(user_marker: Path, root_marker: Path) -> str:
    u_val = parse_marker_date(_read_text(user_marker))
    r_val = parse_marker_date(_read_text(root_marker))
    if u_val == "fail" or r_val == "fail":
        return "fail"
    dates = [v for v in (u_val, r_val) if DATE_RE.match(v)]
    if dates:
        return max(dates)
    if u_val != "none":
        return u_val
    return r_val


def _phone_from_status_json(path: Path, now: float) -> tuple[str, str] | None:
    raw = _read_text(path)
    if not raw:
        return None
    try:
        doc = json.loads(raw)
        gen = float(doc["generated"])
    except (ValueError, KeyError, TypeError):
        return None
    if now - gen > STATUS_MAX_AGE_S or now - gen < -120:
        return None
    phone = doc.get("phone")
    if not isinstance(phone, dict):
        return None

    # phone up/down
    phone_state = "unknown"
    units = phone.get("units") or {}
    containers = phone.get("containers") or {}
    missing = phone.get("missing_roles") or []
    agent = units.get("agent") if isinstance(units, dict) else None
    any_bad_ctr = any(
        isinstance(c, dict) and c.get("state") == "failed" for c in containers.values()
    )
    if missing or any_bad_ctr:
        phone_state = "down"
    elif isinstance(agent, dict) and agent.get("active"):
        phone_state = "up" if agent.get("active") == "active" else "down"
    elif containers:
        all_ok = all(isinstance(c, dict) and c.get("state") == "ok" for c in containers.values())
        phone_state = "up" if all_ok else "unknown"

    # sip yes/no
    sip_state = "unknown"
    sip = phone.get("sip")
    regs = sip.get("registrations") if isinstance(sip, dict) else None
    if isinstance(regs, list) and regs:
        sip_state = "yes" if all(r == "Registered" for r in regs) else "no"
    return phone_state, sip_state


def _phone_fallback(runner=_run) -> tuple[str, str]:
    phone_state = "unknown"
    sip_state = "unknown"
    rc, out, _ = runner(["systemctl", "is-active", "voice-ai-agent.service"], 10.0)
    st = out.strip()
    if rc == 0 and st == "active":
        phone_state = "up"
    elif st in ("inactive", "failed", "deactivating", "activating"):
        phone_state = "down"

    rc_ps, ps_out, _ = runner(
        ["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Image}}\t{{.Status}}"], 10.0
    )
    if rc_ps == 0:
        bridge_name = ""
        found_roles = set()
        any_down = False
        for line in ps_out.splitlines():
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            name, img, status = parts[0].strip(), parts[1].lower(), parts[2].strip()
            for role, needle in (
                ("sip", "livekit/sip"),
                ("server", "livekit/livekit-server"),
                ("bridge", "asterisk"),
                ("redis", "redis"),
            ):
                if needle in img:
                    found_roles.add(role)
                    if not status.startswith("Up") or "unhealthy" in status:
                        any_down = True
                    if role == "bridge":
                        bridge_name = name
                    break
        if found_roles:
            if any_down:
                phone_state = "down"
            elif phone_state == "unknown" and {"sip", "server", "bridge", "redis"} <= found_roles:
                phone_state = "up"
        if bridge_name:
            rc_ast, ast_out, _ = runner(
                ["docker", "exec", bridge_name, "asterisk", "-rx", "pjsip show registrations"],
                10.0,
            )
            if rc_ast == 0:
                regs: list[str] = []
                for ln in ast_out.splitlines():
                    if "/sip" not in ln:
                        continue
                    m = re.search(r"\b(" + REG_WORDS + r")\b", ln)
                    regs.append(m.group(1) if m else "Unknown")
                if regs:
                    sip_state = "yes" if all(r == "Registered" for r in regs) else "no"
    return phone_state, sip_state


def collect_health(
    env: dict[str, str] | None = None,
    now: float | None = None,
    runner=_run,
    probe_fn=probe_http_head,
    probes: dict[str, tuple[str, str]] | None = None,
) -> dict[str, str]:
    env = dict(os.environ if env is None else env)
    now_f = float(time.time() if now is None else now)
    home = Path(env.get("HOME") or "/")
    box_state = Path(env.get("BOX_HEALTH_BOX_STATE") or home / ".local/state/roxira-box")
    gate_state = Path(env.get("BOX_HEALTH_GATE_STATE") or home / ".local/state/roxira-merge-gate")
    gate_cfg = Path(
        env.get("BOX_HEALTH_GATE_CONF") or home / ".config/roxira-merge-gate/merge_gate.toml"
    )
    status_json = Path(
        env.get("BOX_HEALTH_STATUS_JSON") or home / ".local/share/roxira-status/www/status.json"
    )
    meminfo_path = Path(env.get("BOX_HEALTH_MEMINFO") or "/proc/meminfo")
    root_disk = env.get("BOX_HEALTH_ROOT_DISK") or "/"
    data_disk = env.get("BOX_HEALTH_DATA_DISK") or "/srv/data"
    root_restic = Path(env.get("BOX_HEALTH_ROOT_RESTIC") or "/var/lib/roxira/last-backup")

    net = collect_network(env, probe_fn=probe_fn, probes=probes)
    phone_pair = _phone_from_status_json(status_json, now_f)
    if phone_pair is None:
        phone_pair = _phone_fallback(runner=runner)

    return {
        "t": str(int(now_f)),
        "proxy": net["proxy"],
        "reg": net["reg"],
        "pypi": net["pypi"],
        "disk": disk_used_pct(root_disk),
        "srv": disk_used_pct(data_disk) if Path(data_disk).exists() else "unknown",
        "ram": parse_ram_avail_gib(_read_text(meminfo_path)),
        "phone": phone_pair[0],
        "sip": phone_pair[1],
        "gate": collect_gate(gate_state, gate_cfg),
        "mirror": parse_marker_date(_read_text(box_state / "mirror.last")),
        "restic": collect_restic(box_state / "backup.last", root_restic),
        "export": parse_marker_date(_read_text(box_state / "export.last")),
        "drill": parse_marker_date(_read_text(box_state / "backup-drill.last")),
    }


def format_line(fields: dict[str, str]) -> str:
    parts = ["v1"]
    for key in FIELD_ORDER:
        val = str(fields.get(key, "unknown")).strip()
        if not SAFE_VAL_RE.match(val) or not FIELD_PATTERNS[key].match(val):
            raise ValueError(f"invalid health field {key}={val!r}")
        parts.append(f"{key}={val}")
    return " ".join(parts)


# --------------------------------------------------------------------------- parser (live_state)


def parse_health(raw: str | None) -> dict[str, str | int | None] | None:
    """Parse a `CI_BOX_HEALTH` v1 line into typed fields, or None if invalid/missing."""
    text = (raw or "").strip()
    if not text or "\n" in text or "\r" in text:
        return None
    tokens = text.split()
    if len(tokens) < 2 or tokens[0] != "v1":
        return None
    parsed: dict[str, str | int | None] = {}
    for tok in tokens[1:]:
        key, sep, val = tok.partition("=")
        if not sep or not key or not val or not SAFE_VAL_RE.match(val):
            return None
        if key in FIELD_PATTERNS and not FIELD_PATTERNS[key].match(val):
            return None
        if key in ("t", "disk", "srv", "ram"):
            parsed[key] = None if val == "unknown" else int(val)
        else:
            parsed[key] = val
    if not isinstance(parsed.get("t"), int):
        return None
    return parsed


def _age_bucket(seconds: int) -> str:
    s = max(0, seconds)
    if s < 3600:
        return f"{s // 60}m"
    if s < 172800:
        return f"{s // 3600}h"
    return f"{s // 86400}d"


def format_health_summary(raw: str | None, now_ts: int | None = None) -> str | None:
    """Render a compact one-line summary for scripts/dev/live_state.py, or None if unparsable."""
    d = parse_health(raw)
    if d is None:
        return None
    now_i = int(time.time() if now_ts is None else now_ts)
    ts = int(d["t"])  # type: ignore[arg-type]
    age_s = _age_bucket(now_i - ts)
    disk = f"{d['disk']}%" if d.get("disk") is not None else "?"
    srv = f"{d['srv']}%" if d.get("srv") is not None else "?"
    ram = f"{d['ram']}G" if d.get("ram") is not None else "?"
    return (
        f"health {age_s}: proxy={d.get('proxy', '?')} reg={d.get('reg', '?')} "
        f"pypi={d.get('pypi', '?')} disk={disk} srv={srv} ram={ram} "
        f"phone={d.get('phone', '?')} sip={d.get('sip', '?')} gate={d.get('gate', '?')} "
        f"mirror={d.get('mirror', '?')} restic={d.get('restic', '?')} "
        f"export={d.get('export', '?')} drill={d.get('drill', '?')}"
    )


# --------------------------------------------------------------------------- publisher


def publish_variable(
    line: str,
    repo: str = REPO,
    var_name: str = VAR_NAME,
    proxy: str = "",
    dry_run: bool = False,
    runner=_run,
) -> int:
    if parse_health(line) is None:
        raise ValueError("refusing to publish malformed CI_BOX_HEALTH line")
    print(line)
    if dry_run:
        return 0
    env = {"GH_PROMPT_DISABLED": "1"}
    if proxy:
        for k in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
            env[k] = proxy
    rc, _, err = runner(
        [
            "gh",
            "api",
            "-X",
            "PATCH",
            f"repos/{repo}/actions/variables/{var_name}",
            "-f",
            f"name={var_name}",
            "-f",
            f"value={line}",
        ],
        30.0,
        env,
    )
    if rc == 0:
        return 0
    if "404" in err or "Not Found" in err:
        rc2, _, err2 = runner(
            [
                "gh",
                "api",
                "-X",
                "POST",
                f"repos/{repo}/actions/variables",
                "-f",
                f"name={var_name}",
                "-f",
                f"value={line}",
            ],
            30.0,
            env,
        )
        if rc2 == 0:
            return 0
        print(f"box-health: gh api POST failed: {err2[:200]}", file=sys.stderr)
        return 1
    print(f"box-health: gh api PATCH failed: {err[:200]}", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("print", help="collect and print the CI_BOX_HEALTH line")
    pub = sub.add_parser("publish", help="collect, print, and write repo variable CI_BOX_HEALTH")
    pub.add_argument("--repo", default=os.environ.get("BOX_HEALTH_REPO") or REPO)
    pub.add_argument("--dry-run", action="store_true", help="print only, do not call gh api")
    a = ap.parse_args(argv)
    line = format_line(collect_health())
    if a.cmd == "print":
        print(line)
        return 0
    proxy = (os.environ.get("BOX_HEALTH_PROXY") or os.environ.get("HTTPS_PROXY") or "").strip()
    return publish_variable(line, repo=a.repo, proxy=proxy, dry_run=a.dry_run)


if __name__ == "__main__":
    sys.exit(main())
