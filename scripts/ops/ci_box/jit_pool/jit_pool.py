#!/usr/bin/env python3
"""JIT runner pool controller for the CI box (R20-8, #1024). Runs as `mahanfilms` from a user timer.

Why this shape: `generate-jitconfig` needs repo admin. That credential stays with `mahanfilms` (its
existing gh login); the `runner` user, which executes untrusted job code, only ever receives
single-use JIT configs through a spool directory (`/srv/data/ci-jit/spool/<slot>/`, group `ci-jit`,
created by `08_root_ci_pool.sh`). `jit_launcher.sh` (user `runner`) consumes one config, runs one
job (light: in a fresh container; docker: in a fresh runner directory), and GitHub removes the
runner when the job ends.

Each tick:
  1. kill switch `~/.config/roxira-jit/STOP` -> exit; lock so ticks never overlap;
  2. list the repo's runners; delete pool runners (`jit-<slot>-<epoch>-<hex>`) that are offline and
     older than `stale_after_s` (a config that was never started), and their spool files;
  3. per slot: while the slot has fewer registered pool runners than live launchers + `ahead`
     (a minted config is registered at once, offline until a launcher starts it), and no
     `~/.config/roxira-jit/HOLD` (load shedding), mint a JIT config;
  4. heartbeat: write the repo variable `CI_BOX_HEARTBEAT` = "<epoch> <light-ok> <docker-ok>" (read
     by scripts/ci/pick_runner.sh in auto mode), at most every `heartbeat_every_s` unless it changed.
     A slot is "ok" while its launcher is alive (heartbeat file < 120 s old), not on HOLD, and its
     reachability probes pass (HEAD pinned manifests on public.ecr.aws and ghcr.io, plus PyPI and npm
     for light, via the proxy env); a busy slot stays ok, so jobs queue on the box instead of spending
     hosted minutes.
Never logs or prints a JIT config. Python stdlib only; GitHub through `gh api` (optional proxy).
"""
from __future__ import annotations

import argparse
import fcntl
import json
import logging
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

log = logging.getLogger("jit_pool")

OCI_ACCEPT = (
    "application/vnd.oci.image.index.v1+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)
PROBE_USER_AGENT = "roxira-jit-probe/1.0"

DEFAULTS = {
    "repo": "Mahan-film/roxira-platform",
    "dry_run": True,
    "proxy": "",
    "probe_proxy": "",
    "probe_timeout_s": 10,
    "probe_targets": {
        "public.ecr.aws": {
            "kind": "oci",
            "url": "https://public.ecr.aws/v2/docker/library/ubuntu/manifests/sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289",
            "slots": ["light", "docker"],
        },
        "ghcr.io": {
            "kind": "oci",
            "url": "https://ghcr.io/v2/open-feature/flagd/manifests/sha256:a1b6de22ef4f8a4f10af2f9d0009ccef946d707d4211db342f0f2422778b764a",
            "slots": ["light", "docker"],
        },
        "pypi": {
            "kind": "http",
            "url": "https://pypi.org/simple/pytest/",
            "slots": ["light"],
        },
        "npm": {
            "kind": "http",
            "url": "https://registry.npmjs.org/typescript/latest",
            "slots": ["light"],
        },
    },
    "spool_dir": "/srv/data/ci-jit/spool",
    "state_dir": "~/.local/state/roxira-jit",
    "control_dir": "~/.config/roxira-jit",
    "runner_group_id": 1,
    "stale_after_s": 300,
    # a pre-minted config waiting in the spool (all launchers busy) is not stale until this age
    "spool_max_age_s": 3600,
    "launcher_alive_s": 120,
    "heartbeat_variable": "CI_BOX_HEARTBEAT",
    "heartbeat_every_s": 120,
    "slots": {
        # ahead = configs minted beyond one per live launcher, so a launcher that finishes a job
        # claims the next one at once instead of waiting for the next tick (35-70 s per job).
        "light": {"labels": ["self-hosted", "linux-box", "jit", "slot-light"], "ahead": 1},
        "docker": {"labels": ["self-hosted", "linux-box", "jit", "slot-docker"], "ahead": 1},
    },
}
SLOT_RE = re.compile(r"^[a-z]+$")
NAME_RE = re.compile(r"^jit-(?P<slot>[a-z]+)-(?P<ts>\d{10})-(?P<rand>[0-9a-f]{6})$")


class GhError(RuntimeError):
    pass


class GhApi:
    """Thin wrapper over `gh api`; same pattern as merge_gate.py. Raises GhError."""

    def __init__(self, proxy: str = ""):
        self.env = dict(os.environ)
        if proxy:
            for k in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
                self.env[k] = proxy

    def __call__(self, method: str, path: str, fields: dict | None = None):
        cmd = ["gh", "api", "-X", method, path]
        for k, v in (fields or {}).items():
            if isinstance(v, list):
                for item in v:
                    cmd += ["-f", f"{k}[]={item}"]
            elif isinstance(v, int):
                cmd += ["-F", f"{k}={v}"]
            else:
                cmd += ["-f", f"{k}={v}"]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, env=self.env, timeout=90)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise GhError(type(e).__name__) from e
        if r.returncode != 0:
            # gh errors never echo request bodies; still cap and strip anything config-like.
            raise GhError(redact((r.stderr or r.stdout).strip()[:300]))
        out = r.stdout.strip()
        return json.loads(out) if out else None


def redact(text: str) -> str:
    return re.sub(r"[A-Za-z0-9+/=_-]{40,}", "[redacted]", text)


def _host_bypassed(host: str, no_proxy: str) -> bool:
    h = host.split(":", 1)[0].strip("[]").lower()
    if not h or not no_proxy:
        return False
    for raw in no_proxy.split(","):
        pat = raw.strip().lower().lstrip(".")
        if not pat:
            continue
        if pat == "*" or h == pat or h.endswith("." + pat):
            return True
    return False


def resolve_probe_proxies(url: str, proxy: str = "", env: dict[str, str] | None = None) -> dict[str, str]:
    """Return urllib proxy mapping matching dockerd/GhApi proxy env, honoring NO_PROXY."""
    source = os.environ if env is None else env
    no_proxy = source.get("no_proxy") or source.get("NO_PROXY") or ""
    host = urllib.parse.urlsplit(url).hostname or ""
    if host and _host_bypassed(host, no_proxy):
        return {}
    explicit = proxy.strip()
    if explicit:
        return {"http": explicit, "https": explicit}
    proxies: dict[str, str] = {}
    for scheme in ("http", "https"):
        val = (source.get(f"{scheme}_proxy") or source.get(f"{scheme.upper()}_PROXY") or "").strip()
        if val:
            proxies[scheme] = val
    return proxies


def _opener_for_url(url: str, proxy: str = "", env: dict[str, str] | None = None):
    return urllib.request.build_opener(urllib.request.ProxyHandler(resolve_probe_proxies(url, proxy=proxy, env=env)))


def _parse_bearer_challenge(header: str) -> tuple[str, dict[str, str]] | None:
    if not header or not header.lstrip().lower().startswith("bearer "):
        return None
    params = dict(re.findall(r'([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"', header))
    realm = params.get("realm", "").strip()
    parsed = urllib.parse.urlsplit(realm)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    query_params = {k: v for k, v in params.items() if k in ("service", "scope") and v}
    return realm, query_params


def probe_target(
    name: str,
    spec: dict,
    proxy: str = "",
    timeout: float = 10.0,
    env: dict[str, str] | None = None,
    opener_factory=None,
) -> tuple[bool, str]:
    """Probe one registry manifest (HEAD + optional OCI Bearer auth) or package index (HEAD)."""
    kind = str(spec.get("kind") or "http")
    url = str(spec.get("url") or "")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False, "invalid url"
    make_opener = opener_factory or (lambda target_url: _opener_for_url(target_url, proxy=proxy, env=env))
    deadline = time.monotonic() + max(float(timeout), 0.1)

    def remaining() -> float:
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("probe timeout")
        return rem

    def do_head(extra_headers: dict[str, str] | None = None) -> int:
        headers = {"User-Agent": PROBE_USER_AGENT}
        if kind == "oci":
            headers["Accept"] = OCI_ACCEPT
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(url, method="HEAD", headers=headers)
        with make_opener(url).open(req, timeout=remaining()) as resp:
            return int(resp.status)

    try:
        status = do_head()
        return (200 <= status < 300), f"http {status}"
    except urllib.error.HTTPError as exc:
        if kind == "oci" and exc.code == 401:
            challenge = _parse_bearer_challenge(exc.headers.get("WWW-Authenticate", "") if exc.headers else "")
            if not challenge:
                return False, "http 401 (no bearer realm)"
            realm, params = challenge
            qs = urllib.parse.urlencode(params)
            tok_url = f"{realm}{'&' if '?' in realm else '?'}{qs}" if qs else realm
            try:
                tok_req = urllib.request.Request(tok_url, headers={"User-Agent": PROBE_USER_AGENT})
                with make_opener(tok_url).open(tok_req, timeout=remaining()) as tok_resp:
                    tok_data = json.loads(tok_resp.read(65536).decode("utf-8"))
                tok = (tok_data or {}).get("token") or (tok_data or {}).get("access_token")
                if not isinstance(tok, str) or not tok:
                    return False, "missing bearer token"
                status = do_head({"Authorization": f"Bearer {tok}"})
                return (200 <= status < 300), f"http {status}"
            except urllib.error.HTTPError as auth_exc:
                return False, f"auth http {auth_exc.code}"
            except (urllib.error.URLError, TimeoutError, OSError, ValueError) as auth_exc:
                return False, redact(f"auth {type(auth_exc).__name__}")
        return False, f"http {exc.code}"
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        return False, redact(type(exc).__name__)


def probe_all(cfg: dict, probe_fn=probe_target, env: dict[str, str] | None = None) -> dict[str, tuple[bool, str]]:
    """Run all configured reachability probes concurrently (bounded by probe_timeout_s)."""
    targets = cfg.get("probe_targets") or {}
    if not targets:
        return {}
    proxy = str(cfg.get("probe_proxy") or cfg.get("proxy") or "").strip()
    timeout = float(cfg.get("probe_timeout_s", 10))
    results: dict[str, tuple[bool, str]] = {}
    with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
        futs = {
            name: pool.submit(probe_fn, name, spec, proxy=proxy, timeout=timeout, env=env)
            for name, spec in targets.items()
        }
        for name, fut in futs.items():
            try:
                results[name] = fut.result()
            except Exception as exc:  # defensive: a broken probe never crashes the pool tick
                results[name] = (False, redact(type(exc).__name__))
    return results


def load_config(path: str | None) -> dict:
    cfg = json.loads(json.dumps(DEFAULTS))
    if path and Path(path).exists():
        with open(path, "rb") as fh:
            user = tomllib.load(fh)
        slots = user.pop("slots", None)
        probe_targets = user.pop("probe_targets", None)
        cfg.update(user)
        if slots:
            cfg["slots"] = slots
        if probe_targets is not None:
            cfg["probe_targets"] = probe_targets
    for slot, spec in cfg["slots"].items():
        if not SLOT_RE.match(slot):
            raise ValueError(f"bad slot name {slot!r}")
        labels = spec.get("labels") or []
        if "self-hosted" not in labels or "hp" in labels:
            # `hp` belongs to the old persistent runner; a JIT slot must never steal its jobs.
            raise ValueError(f"slot {slot}: labels must include self-hosted and not hp")
        ahead = spec.get("ahead", 0)
        if not isinstance(ahead, int) or isinstance(ahead, bool) or not 0 <= ahead <= 4:
            raise ValueError(f"slot {slot}: ahead must be an integer 0..4")
    probe_timeout = cfg.get("probe_timeout_s", 10)
    if isinstance(probe_timeout, bool) or not isinstance(probe_timeout, (int, float)) or not 1 <= probe_timeout <= 60:
        raise ValueError("probe_timeout_s must be a number in 1..60")
    for name, spec in (cfg.get("probe_targets") or {}).items():
        if not isinstance(spec, dict):
            raise ValueError(f"probe_targets.{name} must be a table")
        if spec.get("kind", "http") not in ("oci", "http"):
            raise ValueError(f"probe_targets.{name}: kind must be oci or http")
        parsed = urllib.parse.urlsplit(str(spec.get("url") or ""))
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"probe_targets.{name}: invalid url")
        if not isinstance(spec.get("slots"), list) or not all(isinstance(s, str) for s in spec["slots"]):
            raise ValueError(f"probe_targets.{name}: slots must be a list of slot names")
    return cfg


def parse_name(name: str) -> tuple[str, int] | None:
    m = NAME_RE.match(name or "")
    return (m.group("slot"), int(m.group("ts"))) if m else None


class Pool:
    def __init__(self, cfg: dict, api, now: float | None = None, probe=None):
        self.cfg = cfg
        self.api = api
        self.now = int(now if now is not None else time.time())
        self.repo = cfg["repo"]
        self.spool = Path(cfg["spool_dir"])
        self.control = Path(os.path.expanduser(cfg["control_dir"]))
        self.state_path = Path(os.path.expanduser(cfg["state_dir"])) / "state.json"
        self.dry = bool(cfg["dry_run"])
        self.probe = probe if probe is not None else (lambda: probe_all(self.cfg))
        self.actions: list[str] = []

    # ---- spool -------------------------------------------------------------------------------
    def pending(self, slot: str) -> list[Path]:
        d = self.spool / slot
        return sorted(p for p in d.glob("jit-*.jit")) if d.is_dir() else []

    def _fresh(self, path: Path) -> bool:
        try:
            age = self.now - path.stat().st_mtime
        except OSError:
            return False
        return -60 <= age <= int(self.cfg["launcher_alive_s"])

    def launchers_alive(self, slot: str) -> int:
        """Live launcher units of a slot: each touches <spool>/<slot>/.alive.<instance>. A launcher from
        before that change only touches .alive and counts as one."""
        d = self.spool / slot
        n = sum(1 for f in d.glob(".alive.*") if self._fresh(f)) if d.is_dir() else 0
        if n == 0 and self._fresh(d / ".alive"):
            n = 1
        return n

    def launcher_alive(self, slot: str) -> bool:
        return self.launchers_alive(slot) > 0

    def write_spool(self, slot: str, name: str, encoded: str) -> None:
        d = self.spool / slot
        fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-")
        try:
            os.fchmod(fd, 0o640)
            with os.fdopen(fd, "w") as fh:
                fh.write(encoded)
            os.replace(tmp, d / f"{name}.jit")
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise

    # ---- state -------------------------------------------------------------------------------
    def load_state(self) -> dict:
        try:
            return json.loads(self.state_path.read_text())
        except (OSError, ValueError):
            return {}

    def save_state(self, data: dict) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.state_path.parent)
        with os.fdopen(fd, "w") as fh:
            json.dump(data, fh)
        os.replace(tmp, self.state_path)

    # ---- steps -------------------------------------------------------------------------------
    def runners(self) -> list[dict]:
        # One page of 100 is plenty for one repo; gh 2.46 on the box has no --slurp (see #1035).
        data = self.api("GET", f"repos/{self.repo}/actions/runners?per_page=100") or {}
        return list(data.get("runners") or []) if isinstance(data, dict) else list(data)

    def cleanup(self, runners: list[dict]) -> list[dict]:
        keep = []
        stale = int(self.cfg["stale_after_s"])
        for r in runners:
            parsed = parse_name(r.get("name", ""))
            if not parsed or parsed[0] not in self.cfg["slots"]:
                keep.append(r)
                continue
            slot, ts = parsed
            # never delete a busy runner: a network blip can show a runner offline mid-job
            spooled = (self.spool / slot / f"{r['name']}.jit").exists()
            limit = int(self.cfg["spool_max_age_s"]) if spooled else stale
            if r.get("status") == "offline" and not r.get("busy") and self.now - ts > limit:
                self.actions.append(f"delete stale {r['name']}")
                if not self.dry:
                    try:
                        self.api("DELETE", f"repos/{self.repo}/actions/runners/{int(r['id'])}")
                    except GhError as e:
                        log.warning("delete %s failed: %s", r["name"], e)
                        keep.append(r)
                        continue
                    (self.spool / slot / f"{r['name']}.jit").unlink(missing_ok=True)
                continue
            keep.append(r)
        return keep

    def mint(self, slot: str) -> str:
        name = f"jit-{slot}-{self.now:010d}-{secrets.token_hex(3)}"
        self.actions.append(f"mint {name}")
        if self.dry:
            return name
        data = self.api("POST", f"repos/{self.repo}/actions/runners/generate-jitconfig", {
            "name": name,
            "runner_group_id": int(self.cfg["runner_group_id"]),
            "labels": list(self.cfg["slots"][slot]["labels"]),
            "work_folder": "_work",
        })
        encoded = (data or {}).get("encoded_jit_config")
        if not encoded:
            raise GhError("generate-jitconfig returned no config")
        self.write_spool(slot, name, encoded)
        return name

    @staticmethod
    def _probe_ok(entry) -> bool:
        if isinstance(entry, tuple):
            return bool(entry[0])
        return bool(entry)

    def _slot_reachability(self, slot: str, probe_results: dict | None) -> tuple[bool, list[str]]:
        if probe_results is None:
            return True, []
        failed: list[str] = []
        for name, spec in (self.cfg.get("probe_targets") or {}).items():
            if slot not in (spec.get("slots") or ()):
                continue
            if name not in probe_results or not self._probe_ok(probe_results[name]):
                failed.append(name)
        return len(failed) == 0, failed

    def slot_status(self, runners: list[dict], probe_results: dict | None = None) -> dict[str, dict]:
        held = (self.control / "HOLD").exists()
        out = {}
        for slot in self.cfg["slots"]:
            mine = [r for r in runners if (parse_name(r.get("name", "")) or ("",))[0] == slot]
            online = [r for r in mine if r.get("status") == "online"]
            reachable, failed_probes = self._slot_reachability(slot, probe_results)
            out[slot] = {
                # registered pool runners (online, or offline but younger than stale_after_s:
                # a config waiting in the spool or a runner still starting)
                "present": len(mine),
                "online": len(online),
                "busy": sum(1 for r in online if r.get("busy")),
                "pending": len(self.pending(slot)),
                "alive": self.launcher_alive(slot),
                "launchers": self.launchers_alive(slot),
                "held": held,
                "reachable": reachable,
                "failed_probes": failed_probes,
            }
        return out

    def heartbeat(self, status: dict[str, dict], state: dict) -> None:
        def ok(slot: str) -> int:
            s = status.get(slot) or {}
            return int(bool(s.get("alive")) and not s.get("held") and bool(s.get("reachable", True)))
        value = f"{self.now} {ok('light')} {ok('docker')}"
        last = state.get("heartbeat") or {}
        same = (last.get("value", "").split(" ")[1:] == value.split(" ")[1:])
        if same and self.now - int(last.get("at", 0)) < int(self.cfg["heartbeat_every_s"]):
            return
        var = self.cfg["heartbeat_variable"]
        self.actions.append(f"heartbeat {var}={value}")
        if not self.dry:
            try:
                self.api("PATCH", f"repos/{self.repo}/actions/variables/{var}", {"name": var, "value": value})
            except GhError as e:
                if "404" not in str(e) and "Not Found" not in str(e):
                    raise
                self.api("POST", f"repos/{self.repo}/actions/variables", {"name": var, "value": value})
        state["heartbeat"] = {"value": value, "at": self.now}

    def tick(self) -> dict:
        if (self.control / "STOP").exists():
            log.info("STOP present; doing nothing")
            return {"stopped": True}
        state = self.load_state()
        runners = self.cleanup(self.runners())
        probe_results = self.probe()
        status = self.slot_status(runners, probe_results=probe_results)
        observed = json.loads(json.dumps(status))  # what --status shows: before this tick mints
        for slot, s in status.items():
            if not s["reachable"]:
                log.warning("slot %s: reachability probe failed (%s); heartbeat will report 0",
                            slot, ", ".join(s["failed_probes"]))
            if s["held"]:
                log.info("slot %s: HOLD (load shedding), not minting", slot)
            elif not s["alive"]:
                log.info("slot %s: launcher not alive, not minting", slot)
            else:
                # one runner per live launcher plus `ahead` pre-minted configs
                target = s["launchers"] + int(self.cfg["slots"][slot].get("ahead", 0))
                while s["present"] < target:
                    self.mint(slot)
                    s["present"] += 1
                    s["pending"] += 1
        self.heartbeat(status, state)
        if not self.dry:
            self.save_state(state)
        for a in self.actions:
            log.info("%s%s", "[dry-run] " if self.dry else "", a)
        return {"status": observed, "actions": self.actions, "probes": probe_results}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default="~/.config/roxira-jit/jit_pool.toml")
    ap.add_argument("--dry-run", action="store_true", help="force dry-run whatever the config says")
    ap.add_argument("--status", action="store_true", help="print slot status (names and counts only)")
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    cfg = load_config(os.path.expanduser(a.config))
    if a.dry_run or a.status:
        cfg["dry_run"] = True
    state_dir = Path(os.path.expanduser(cfg["state_dir"]))
    state_dir.mkdir(parents=True, exist_ok=True)
    with open(state_dir / "lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.info("another tick is running")
            return 0
        pool = Pool(cfg, GhApi(cfg.get("proxy", "")))
        try:
            result = pool.tick()
        except GhError as e:
            log.error("GitHub error: %s", e)
            return 1
    if a.status:
        for slot, s in (result.get("status") or {}).items():
            reach = "ok" if s.get("reachable", True) else f"down({','.join(s.get('failed_probes') or [])})"
            print(f"{slot}: registered={s['present']} online={s['online']} busy={s['busy']} pending={s['pending']} "
                  f"launchers={s.get('launchers', 0)} "
                  f"launcher={'alive' if s['alive'] else 'down'} hold={'yes' if s['held'] else 'no'} "
                  f"reach={reach}")
        for act in result.get("actions") or []:
            print(f"would {act}" if cfg["dry_run"] else act)
    return 0


if __name__ == "__main__":
    sys.exit(main())
