#!/usr/bin/env python3
"""Live state snapshot for any new chat, hub or agent (no model call, stdlib only).

Docs go stale; GitHub, production and DNS do not. This prints the facts a new session
needs before it trusts docs/STATE.md:

  GitHub   main HEAD, merge queue, open PRs by state and hold label, last merges,
           main CI, box runners + heartbeat age + CI_BOX_HEALTH, CI_RUNNER_MODE, newest hub notes on
           #592 and #965.
  --prod   production via the read-only `ssh roxira-prod` alias: deployed HEAD vs main,
           last autodeploy result, disk, memory/swap, containers, failed units.
  --sites  HTTP code and TLS days left for the three public domains.

Every source is time-limited and optional: a failure prints "unavailable" and the script
still exits 0, so it is safe as a SessionStart hook. It never prints addresses, env
values or secrets (production output is reduced to fixed fields on the server side).

Usage:
  python3 scripts/dev/live_state.py              # GitHub only (fast, hook default)
  python3 scripts/dev/live_state.py --all        # GitHub + prod + sites
  python3 scripts/dev/live_state.py --all --out /tmp/live.md
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import importlib.util
import json
import shutil
import socket
import ssl
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = "Mahan-film/roxira-platform"
DOMAINS = ("ghazihoushmand.ir", "roxira.ir", "roxira.net")
HOLD_LABELS = ("merge-queue", "needs-human", "do-not-merge")
TIMEOUT = 12

# Fixed-field production probe. Runs on the server; prints only these keys.
PROD_PROBE = r"""
cd /opt/roxira_platform 2>/dev/null || exit 0
echo "head=$(git rev-parse HEAD 2>/dev/null)"
echo "dirty=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
python3 - <<'PY' 2>/dev/null
import json
try:
    d = json.load(open("/root/deploy-state/autodeploy-last.json"))
    print("deploy_time=%s" % d.get("time", ""))
    print("deploy_result=%s" % d.get("result", ""))
    print("deploy_target=%s" % d.get("target", ""))
except Exception:
    print("deploy_result=unreadable")
PY
echo "disk=$(df --output=pcent / | tail -1 | tr -d ' ')"
free -m | awk '/^Mem:/{print "mem_used_mb="$3; print "mem_total_mb="$2} /^Swap:/{print "swap_used_mb="$3}'
echo "containers=$(docker ps -q 2>/dev/null | wc -l | tr -d ' ')"
echo "unhealthy=$(docker ps --filter health=unhealthy --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')"
echo "failed_units=$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' | tr '\n' ' ')"
echo "uptime=$(uptime -p 2>/dev/null)"
"""


def run(cmd: list[str], timeout: int = TIMEOUT, stdin: str | None = None) -> str | None:
    try:
        p = subprocess.run(cmd, input=stdin, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    return p.stdout if p.returncode == 0 else None


def gh_json(args: list[str], timeout: int = TIMEOUT):
    if not shutil.which("gh"):
        return None
    out = run(["gh", *args], timeout=timeout)
    if out is None:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def now() -> dt.datetime:
    return dt.datetime.now(dt.UTC)


def age(ts: str | None) -> str:
    if not ts:
        return "?"
    try:
        t = dt.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return "?"
    s = int((now() - t).total_seconds())
    if s < 3600:
        return f"{s // 60}m"
    if s < 172800:
        return f"{s // 3600}h"
    return f"{s // 86400}d"


def first_line(body: str, n: int = 110) -> str:
    line = (body or "").strip().splitlines()[0] if (body or "").strip() else ""
    return line[:n]


# ---------- GitHub sources ----------


def src_main():
    d = gh_json(
        [
            "api",
            f"repos/{REPO}/commits/main",
            "--jq",
            "{sha:.sha,date:.commit.committer.date,msg:.commit.message}",
        ]
    )
    return d


def src_prs():
    # mergeStateStatus is expensive for GitHub GraphQL and often returns 502 on 100+ PRs;
    # fall back to REST (no merge state, counted as UNKNOWN) so the PR line never disappears.
    d = gh_json(
        [
            "pr",
            "list",
            "-R",
            REPO,
            "--state",
            "open",
            "--limit",
            "300",
            "--json",
            "number,title,isDraft,labels,mergeStateStatus,updatedAt",
        ],
        timeout=22,
    )
    if d is not None:
        return d
    rest: list = []
    for page in (1, 2, 3):
        chunk = gh_json(
            [
                "api",
                f"repos/{REPO}/pulls?state=open&per_page=100&page={page}",
                "--jq",
                "[.[]|{number,title,isDraft:.draft,labels:[.labels[]|{name}],"
                'mergeStateStatus:"UNKNOWN",updatedAt:.updated_at}]',
            ],
            timeout=15,
        )
        if not chunk:
            break
        rest.extend(chunk)
        if len(chunk) < 100:
            break
    return rest or None


def src_merged():
    return gh_json(
        [
            "pr",
            "list",
            "-R",
            REPO,
            "--state",
            "merged",
            "--limit",
            "20",
            "--json",
            "number,title,mergedAt",
        ]
    )


def src_queue():
    q = (
        '{repository(owner:"Mahan-film",name:"roxira-platform"){mergeQueue(branch:"main")'
        "{entries(first:30){nodes{state pullRequest{number}}}}}}"
    )
    d = gh_json(["api", "graphql", "-f", f"query={q}"])
    try:
        return d["data"]["repository"]["mergeQueue"]["entries"]["nodes"]
    except (TypeError, KeyError):
        return None


def src_ci():
    return gh_json(
        [
            "run",
            "list",
            "-R",
            REPO,
            "--branch",
            "main",
            "--workflow",
            "ci.yml",
            "--event",
            "push",
            "--limit",
            "3",
            "--json",
            "headSha,status,conclusion,createdAt",
        ]
    )


def src_runners():
    return gh_json(
        ["api", f"repos/{REPO}/actions/runners", "--jq", "[.runners[]|{name,status,busy}]"]
    )


def src_vars():
    return gh_json(
        [
            "api",
            f"repos/{REPO}/actions/variables",
            "--jq",
            '[.variables[]|select(.name|test("^CI_(RUNNER_MODE|BOX_HEARTBEAT|BOX_HEALTH)$"))|{name,value,updated_at}]',
        ]
    )


def src_issue_tail(num: int):
    meta = gh_json(["api", f"repos/{REPO}/issues/{num}", "--jq", "{comments:.comments}"])
    if not meta:
        return None
    page = max(1, (meta["comments"] + 99) // 100)
    return gh_json(
        [
            "api",
            f"repos/{REPO}/issues/{num}/comments?per_page=100&page={page}",
            "--jq",
            "[.[]|{user:.user.login,at:.created_at,body:.body}]",
        ]
    )


def src_visibility():
    return gh_json(["repo", "view", REPO, "--json", "visibility"])


# ---------- prod and sites ----------


def src_prod():
    if not shutil.which("ssh"):
        return None
    out = run(
        ["ssh", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", "roxira-prod", "bash -s"],
        timeout=30,
        stdin=PROD_PROBE,
    )
    if out is None:
        return None
    kv = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()
    return kv


def _expiry_days(not_after: str) -> str:
    for fmt in ("%b %d %H:%M:%S %Y %Z", "%b %d %H:%M:%S %Y GMT", "%b  %d %H:%M:%S %Y GMT"):
        try:
            exp = dt.datetime.strptime(" ".join(not_after.split()), " ".join(fmt.split()))
            return str((exp.replace(tzinfo=dt.UTC) - now()).days)
        except ValueError:
            continue
    return "?"


def site(domain: str):
    """HTTP code + TLS days left. curl first (uses the system trust store), Python ssl as fallback."""
    code, days = "FAIL", "?"
    if shutil.which("curl"):
        # curl -v writes the certificate's "expire date" to stderr and the -w code to stdout
        try:
            p = subprocess.run(
                [
                    "curl",
                    "-sv",
                    "-o",
                    "/dev/null",
                    "-m",
                    "12",
                    "-w",
                    "CODE=%{http_code}\n",
                    f"https://{domain}/",
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
            text = p.stdout + p.stderr
        except (OSError, subprocess.SubprocessError):
            text = ""
        for line in text.splitlines():
            if line.startswith("CODE="):
                code = line[5:].strip() or "FAIL"
            elif "expire date:" in line:
                days = _expiry_days(line.split("expire date:", 1)[1].strip())
    if code in ("FAIL", "000"):
        try:
            req = urllib.request.Request(
                f"https://{domain}/", headers={"User-Agent": "roxira-live-state"}
            )
            with urllib.request.urlopen(req, timeout=10) as r:
                code = str(r.status)
        except urllib.error.HTTPError as e:
            code = str(e.code)
        except Exception:
            code = "FAIL"
    if days == "?":
        try:
            ctx = ssl.create_default_context()
            with socket.create_connection((domain, 443), timeout=10) as sock:
                with ctx.wrap_socket(sock, server_hostname=domain) as s:
                    days = _expiry_days(s.getpeercert()["notAfter"])
        except Exception:
            pass
    return domain, code, days


# ---------- render ----------


def _format_box_health(raw: str | None) -> str | None:
    try:
        mod = sys.modules.get("_roxira_box_health")
        if mod is None:
            bh_path = Path(__file__).resolve().parents[1] / "ops/ci_box/box_health/box_health.py"
            if not bh_path.exists():
                return None
            spec = importlib.util.spec_from_file_location("_roxira_box_health", bh_path)
            if spec is None or spec.loader is None:
                return None
            mod = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = mod
            spec.loader.exec_module(mod)
        return mod.format_health_summary(raw)
    except Exception:
        return None


def render(res: dict, want_prod: bool, want_sites: bool) -> str:
    L: list[str] = []
    L.append(f"# Live state ({now():%Y-%m-%d %H:%M} UTC, scripts/dev/live_state.py)")
    L.append("Facts from GitHub/prod right now. Where docs/STATE.md disagrees, this wins.")

    m = res.get("main")
    vis = (res.get("vis") or {}).get("visibility", "?")
    if m:
        L.append(
            f"- main `{m['sha'][:9]}` ({age(m['date'])} ago): {first_line(m['msg'], 80)}; repo {vis}"
        )
    else:
        L.append("- main: unavailable (gh not logged in or offline)")

    ci = res.get("ci")
    if ci:
        c = ci[0]
        L.append(
            f"- main CI (push): {c['status']} {c.get('conclusion') or ''} on `{c['headSha'][:9]}` ({age(c['createdAt'])} ago)"
        )

    prs = res.get("prs")
    if prs is not None:
        by_state: dict[str, int] = {}
        for p in prs:
            by_state[p["mergeStateStatus"]] = by_state.get(p["mergeStateStatus"], 0) + 1
        labels = {
            lb: sum(1 for p in prs if lb in [x["name"] for x in p["labels"]]) for lb in HOLD_LABELS
        }
        owner = sum(1 for p in prs if "[needs owner]" in p["title"].lower())
        drafts = sum(1 for p in prs if p["isDraft"])
        states = ", ".join(f"{k} {v}" for k, v in sorted(by_state.items()))
        lbl = ", ".join(f"{k} {v}" for k, v in labels.items())
        L.append(
            f"- open PRs {len(prs)}: {states}; labels: {lbl}; [needs owner] {owner}; drafts {drafts}"
        )

    q = res.get("queue")
    if q is not None:
        L.append(
            "- merge queue: "
            + (" ".join(f"#{e['pullRequest']['number']}:{e['state']}" for e in q) or "empty")
        )

    mg = sorted(res.get("merged") or [], key=lambda p: p.get("mergedAt") or "", reverse=True)
    if mg:
        L.append(
            f"- last merge {age(mg[0]['mergedAt'])} ago: "
            + ", ".join(f"#{p['number']}" for p in mg[:8])
        )

    rn, vs = res.get("runners"), res.get("vars")
    if rn is not None or vs is not None:
        on = [r["name"] for r in (rn or []) if r["status"] == "online"]
        off = [r["name"] for r in (rn or []) if r["status"] != "online"]
        mode = next((v["value"] for v in (vs or []) if v["name"] == "CI_RUNNER_MODE"), "?")
        hb = next((v for v in (vs or []) if v["name"] == "CI_BOX_HEARTBEAT"), None)
        hb_age = "?"
        if hb:
            try:
                hb_age = age(
                    dt.datetime.fromtimestamp(int(hb["value"].split()[0]), dt.UTC).isoformat()
                )
            except (ValueError, IndexError):
                hb_age = age(hb.get("updated_at"))
        warn = (
            "  << box looks DOWN"
            if hb_age.endswith("d") or (hb_age.endswith("h") and int(hb_age[:-1]) >= 2)
            else ""
        )
        health = next((v for v in (vs or []) if v["name"] == "CI_BOX_HEALTH"), None)
        health_part = ""
        if health is not None:
            summary = _format_box_health(health.get("value"))
            health_part = f"; {summary}" if summary else "; health invalid"
        L.append(
            f"- box: runners online {len(on)} / offline {len(off)}; "
            f"heartbeat {hb_age} old; CI_RUNNER_MODE={mode}{health_part}{warn}"
        )

    for num, key, prefixes in (
        (592, "i592", ("## WAVE", "HUB -> LANES", "BOX:", "MAIN HEALTH")),
        (965, "i965", ("ASK-BOX", "ASK-HUB", "BOX-HANDBACK", "HUB-ANSWER", "REPORT", "BOX")),
    ):
        cm = res.get(key)
        if cm:
            hits = [
                c for c in cm if any((c["body"] or "").lstrip().startswith(p) for p in prefixes)
            ][-3:]
            L.append(f"- #{num} newest hub/box notes (of {len(cm)} on last page):")
            for c in hits:
                L.append(f"  - {c['at'][:16]} {c['user']}: {first_line(c['body'])}")

    if want_prod:
        p = res.get("prod")
        if not p:
            L.append("- prod: unavailable (no `roxira-prod` ssh alias here, or unreachable)")
        else:
            same = "== main" if m and p.get("head") == m["sha"] else "!= main"
            L.append(
                f"- prod HEAD `{p.get('head', '?')[:9]}` ({same}), dirty files {p.get('dirty')}; last autodeploy "
                f"{p.get('deploy_result')} at {p.get('deploy_time', '')[:16]} target `{p.get('deploy_target', '')[:9]}`"
            )
            try:
                mem = f"{int(p['mem_used_mb']) / 1024:.1f}/{int(p['mem_total_mb']) / 1024:.1f} GiB, swap {int(p['swap_used_mb']) / 1024:.1f} GiB"
            except (KeyError, ValueError):
                mem = "?"
            L.append(
                f"- prod disk {p.get('disk')}, RAM {mem}, containers {p.get('containers')}, "
                f"unhealthy [{p.get('unhealthy', '').strip()}], failed units [{p.get('failed_units', '').strip()}], {p.get('uptime')}"
            )

    if want_sites:
        ss = res.get("sites") or []
        L.append("- sites: " + "; ".join(f"{d} {c} (TLS {days}d)" for d, c, days in ss))

    return "\n".join(L) + "\n"


# ---------- lane brief (token-lean start for Antigravity lanes) ----------


def _lane_re(lane: str):
    import re

    return re.compile(rf"(?<![A-Za-z0-9]){re.escape(lane)}(?![0-9])")


def _lane_section(body: str, lane: str, rx) -> list[str]:
    """The lane's own WAVE section (heading naming the lane up to the next heading of the same
    level); falls back to every line that names the lane."""
    lines = body.splitlines()
    for i, ln in enumerate(lines):
        st = ln.lstrip()
        if st.startswith("#") and rx.search(st):
            level = len(st) - len(st.lstrip("#"))
            sec = [st]
            for nxt in lines[i + 1 :]:
                n = nxt.lstrip()
                if n.startswith("#") and len(n) - len(n.lstrip("#")) <= level:
                    break
                if n:
                    sec.append(n)
            return sec[:40]
    return [ln.strip() for ln in lines if rx.search(ln)][:25]


def src_lane(lane: str) -> dict:
    """Everything one lane needs to pick its next row, in a few gh calls."""
    import re

    out: dict = {"lane": lane}
    prs = gh_json(
        [
            "pr",
            "list",
            "-R",
            REPO,
            "--state",
            "open",
            "--limit",
            "300",
            "--json",
            "number,title,headRefName,isDraft,labels,mergeStateStatus",
        ],
        timeout=22,
    )
    if prs is None:  # GraphQL 502 fallback: REST has no merge state
        prs = []
        for page in (1, 2, 3):
            chunk = gh_json(
                [
                    "api",
                    f"repos/{REPO}/pulls?state=open&per_page=100&page={page}",
                    "--jq",
                    "[.[]|{number,title,headRefName:.head.ref,isDraft:.draft,"
                    'labels:[.labels[]|{name}],mergeStateStatus:"UNKNOWN"}]',
                ],
                timeout=15,
            )
            if not chunk:
                break
            prs.extend(chunk)
            if len(chunk) < 100:
                break
    # Lane branches look like agent/antigravity-l5/<slug> or agent/antigravity-l5-<login>/<slug>.
    br = re.compile(rf"^agent/antigravity-{re.escape(lane.lower())}(?:/|-[^/]+/)")
    out["prs"] = [p for p in (prs or []) if br.match(p.get("headRefName") or "")]
    out["issues"] = gh_json(
        [
            "issue",
            "list",
            "-R",
            REPO,
            "--state",
            "open",
            "--label",
            "agent",
            "--label",
            f"lane:{lane}",
            "--limit",
            "50",
            "--json",
            "number,title,labels",
        ]
    )
    meta = gh_json(["api", f"repos/{REPO}/issues/592", "--jq", "{comments:.comments}"])
    comments: list = []
    if meta:
        last = max(1, (meta["comments"] + 99) // 100)
        for page in range(max(1, last - 1), last + 1):
            c = gh_json(
                [
                    "api",
                    f"repos/{REPO}/issues/592/comments?per_page=100&page={page}",
                    "--jq",
                    "[.[]|{user:.user.login,at:.created_at,body:.body}]",
                ]
            )
            comments.extend(c or [])
    rx = _lane_re(lane)
    wave = next(
        (c for c in reversed(comments) if (c["body"] or "").lstrip().startswith("## WAVE")), None
    )
    out["wave_title"] = first_line(wave["body"]) if wave else None
    out["wave_rows"] = _lane_section(wave["body"], lane, rx) if wave else []
    notes = [
        c
        for c in comments
        if (c["body"] or "").lstrip().startswith("HUB -> LANES")
        and (not wave or c["at"] > wave["at"])
    ]
    out["hub_rows"] = [ln.strip() for c in notes for ln in c["body"].splitlines() if rx.search(ln)][
        :15
    ]
    cutoff = (now() - dt.timedelta(hours=2)).isoformat()
    claims = []
    for c in comments:
        if c["at"] >= cutoff[:19]:
            m = re.match(r"\s*taking\s+(.*)", c["body"] or "", re.I)
            if m:
                claims.append(m.group(1)[:80])
    out["claims_2h"] = claims
    return out


def render_lane(d: dict) -> str:
    lane = d["lane"]
    L = [
        f"# Lane brief {lane} ({now():%Y-%m-%d %H:%M} UTC, scripts/dev/live_state.py --lane {lane})"
    ]
    prs = d.get("prs") or []
    owner_wait = [p for p in prs if "WAITING-OWNER" in [x["name"] for x in p["labels"]]]
    wip = len(prs) - len(owner_wait)
    L.append(
        f"- WIP: {wip} open PRs (cap 8; {len(owner_wait)} WAITING-OWNER not counted)"
        + ("  << AT CAP: repair only" if wip >= 8 else "")
    )
    fix = [p for p in prs if p["mergeStateStatus"] in ("DIRTY", "BLOCKED", "UNSTABLE")]
    for p in fix:
        L.append(f"  - repair #{p['number']} [{p['mergeStateStatus']}] {p['title'][:70]}")
    rest = [p for p in prs if p not in fix]
    if rest:
        L.append(
            "  - other own PRs: "
            + ", ".join(f"#{p['number']}:{p['mergeStateStatus']}" for p in rest)
        )
    iss = d.get("issues")
    L.append(
        f"- issues agent+lane:{lane}: "
        + (", ".join(f"#{i['number']} {i['title'][:50]}" for i in iss) if iss else "none")
    )
    L.append(f"- newest WAVE: {d.get('wave_title') or 'not found'}; rows naming {lane}:")
    L.extend(f"  - {r[:160]}" for r in (d.get("wave_rows") or [])) if d.get(
        "wave_rows"
    ) else L.append("  - none")
    if d.get("hub_rows"):
        L.append(f"- HUB -> LANES after that WAVE, lines naming {lane}:")
        L.extend(f"  - {r[:160]}" for r in d["hub_rows"])
    L.append(
        "- claimed by any lane in the last 2 h (skip these): "
        + ("; ".join(d.get("claims_2h") or []) or "none")
    )
    return "\n".join(L) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--lane", help="token-lean brief for one Antigravity lane (e.g. L5); prints only that"
    )
    ap.add_argument(
        "--prod", action="store_true", help="read-only production probe via ssh roxira-prod"
    )
    ap.add_argument("--sites", action="store_true", help="HTTP + TLS check of the public domains")
    ap.add_argument("--all", action="store_true", help="GitHub + prod + sites")
    ap.add_argument("--out", help="also write the snapshot to this file")
    a = ap.parse_args(argv)
    if a.lane:
        try:
            text = render_lane(src_lane(a.lane.upper()))
        except Exception as e:  # never fail a lane start
            text = f"# Lane brief {a.lane}: unavailable ({type(e).__name__})\n"
        sys.stdout.write(text)
        return 0
    want_prod, want_sites = a.prod or a.all, a.sites or a.all

    jobs = {
        "main": src_main,
        "prs": src_prs,
        "merged": src_merged,
        "queue": src_queue,
        "ci": src_ci,
        "runners": src_runners,
        "vars": src_vars,
        "vis": src_visibility,
        "i592": lambda: src_issue_tail(592),
        "i965": lambda: src_issue_tail(965),
    }
    if want_prod:
        jobs["prod"] = src_prod
    if want_sites:
        jobs["sites"] = lambda: [site(d) for d in DOMAINS]

    res: dict = {}
    with cf.ThreadPoolExecutor(max_workers=len(jobs)) as ex:
        futs = {ex.submit(fn): k for k, fn in jobs.items()}
        for f in cf.as_completed(futs):
            try:
                res[futs[f]] = f.result()
            except Exception:
                res[futs[f]] = None

    text = render(res, want_prod, want_sites)
    sys.stdout.write(text)
    if a.out:
        try:
            with open(a.out, "w", encoding="utf-8") as fh:
                fh.write(text)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
