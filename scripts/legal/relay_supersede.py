#!/usr/bin/env python3
"""Decision logic for scripts/legal/relay_publish.sh (stdlib only, no network, no gh calls).

The shell script talks to gh/git; this helper only decides.

  newest   stdin: `gh pr list --json number,headRefName,files` JSON
           stdout: "<number>\\t<headRefName>" then one changed path per line
                   (nothing when there is no open relay/* PR)
  skip     --new NEW.tsv --old OLD.tsv   (lines "path<TAB>blob")
           exit 0 = every new file already is in the newest open relay PR (do not open a PR),
           exit 1 = publish
  close    --new-number N --new-paths FILE   stdin: same JSON as `newest`
           stdout: numbers of older open relay/* PRs that the new PR supersedes, one per line
"""
import argparse
import json
import re
import sys

PREFIX = "relay/"
STAGED = "data/legal/staged/"
GH_FILES_CAP = 100  # gh returns at most 100 files per PR; a PR at the cap may be truncated
_LOCAL_STAMP = re.compile(r"_local-[0-9-]+(?=\.jsonl$)")


def relay_prs(prs):
    return [p for p in (prs or []) if str(p.get("headRefName", "")).startswith(PREFIX)]


def pr_paths(pr):
    return [f["path"] if isinstance(f, dict) else str(f) for f in (pr.get("files") or [])]


def newest_pr(prs):
    """Newest open relay/* PR (highest number), or None."""
    rp = relay_prs(prs)
    return max(rp, key=lambda p: p["number"]) if rp else None


def _norm(path):
    # relay_publish.sh renames a changed tracked file to <stem>_local-<STAMP>.jsonl; the stamp
    # differs every run, so compare without it (the blob id still has to match).
    return _LOCAL_STAMP.sub("", path)


def is_duplicate(new_files, old_files):
    """True when every new (path, blob) is already in old_files (dicts path -> blob id)."""
    if not new_files:
        return False
    old = {(_norm(p), b) for p, b in old_files.items()}
    return all((_norm(p), b) in old for p, b in new_files.items())


def prs_to_close(prs, new_number, new_paths):
    """Older open relay/* PRs whose files are all under data/legal/staged/ and all in new_paths."""
    new_set = set(new_paths)
    out = []
    for pr in relay_prs(prs):
        if pr["number"] >= new_number:
            continue
        files = pr_paths(pr)
        if not files or len(files) >= GH_FILES_CAP:
            continue
        if all(f.startswith(STAGED) and f in new_set for f in files):
            out.append(pr["number"])
    return sorted(out)


def _load_prs(text):
    text = text.strip()
    return json.loads(text) if text else []


def _read_tsv(path):
    res = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.rstrip("\n")
            if line:
                p, _, b = line.partition("\t")
                res[p] = b
    return res


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("newest")
    sk = sub.add_parser("skip")
    sk.add_argument("--new", required=True)
    sk.add_argument("--old", required=True)
    cl = sub.add_parser("close")
    cl.add_argument("--new-number", type=int, required=True)
    cl.add_argument("--new-paths", required=True)
    a = ap.parse_args(argv)

    if a.cmd == "newest":
        pr = newest_pr(_load_prs(sys.stdin.read()))
        if pr:
            print(f"{pr['number']}\t{pr['headRefName']}")
            for p in pr_paths(pr):
                print(p)
        return 0
    if a.cmd == "skip":
        return 0 if is_duplicate(_read_tsv(a.new), _read_tsv(a.old)) else 1
    with open(a.new_paths, encoding="utf-8") as fh:
        paths = [ln.strip() for ln in fh if ln.strip()]
    for n in prs_to_close(_load_prs(sys.stdin.read()), a.new_number, paths):
        print(n)
    return 0


if __name__ == "__main__":
    sys.exit(main())
