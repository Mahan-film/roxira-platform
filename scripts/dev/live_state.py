#!/usr/bin/env python3
"""Live state snapshot for any new chat, hub or agent (no model call, stdlib only).

Docs go stale; GitHub, production and DNS do not. This prints the facts a new session
needs before it trusts docs/STATE.md:

  GitHub   main HEAD, merge queue, open PRs by state and hold label, last merges,
           main CI, box runners + heartbeat age, CI_RUNNER_MODE, newest hub notes on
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
import json
import shutil
import socket
import ssl
import subprocess
import sys
import urllib.request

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
            '[.variables[]|select(.name|test("^CI_(RUNNER_MODE|BOX_HEARTBEAT)$"))|{name,value,updated_at}]',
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
        L.append(
            f"- box: runners online {len(on)} / offline {len(off)}; heartbeat {hb_age} old; CI_RUNNER_MODE={mode}{warn}"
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


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--prod", action="store_true", help="read-only production probe via ssh roxira-prod"
    )
    ap.add_argument("--sites", action="store_true", help="HTTP + TLS check of the public domains")
    ap.add_argument("--all", action="store_true", help="GitHub + prod + sites")
    ap.add_argument("--out", help="also write the snapshot to this file")
    a = ap.parse_args(argv)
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
