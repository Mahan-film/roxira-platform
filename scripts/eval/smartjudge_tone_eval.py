#!/usr/bin/env python3
"""Manual tone/abstention check for the Smart Judge chat endpoint (NOT run by tests or CI).

Sends each question in fixtures/smartjudge_tone_questions.json (next to this script) to a
running instance and records the answer, whether it abstained, the citations, and a simple
naturalness checklist:

  no_forced_headings   no markdown headings / bold-only lines / "label:" section titles
  max_one_disclaimer   at most one lawyer-consultation / not-legal-advice disclaimer
  has_article_citation the answer TEXT names an article ("ماده N"); retrieved sources are
                       recorded separately under "citations" (they are not what the answer cites)

Usage (token is read from the environment only; never write it into a file):
  SMARTJUDGE_TONE_TOKEN=... python3 smartjudge_tone_eval.py https://host --out result.json
It makes real requests (and may consume model quota), so run it by hand against a test
instance.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List

CHAT_PATH = "/api/v1/apps/judge/chat"
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "smartjudge_tone_questions.json"
TOKEN_ENV = "SMARTJUDGE_TONE_TOKEN"

_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_HEADING_MD = re.compile(r"^\s{0,3}#{1,6}\s+\S", re.M)
_HEADING_BOLD = re.compile(r"^\s*(?:\*\*|__)[^*_\n]{1,60}(?:\*\*|__)\s*:?\s*$", re.M)
_HEADING_LABEL = re.compile(
    r"^\s*(?:[-*\d.)\s]*)(?:خلاصه|نتیجه(?:‌|\s)?گیری|پاسخ|تحلیل|مستندات|توصیه|هشدار|نکته)\s*:\s*$", re.M
)
_DISCLAIMER = re.compile(
    r"(?:مشاورهٔ?\s*حقوقی\s*(?:رسمی\s*)?نیست|جایگزین\s*(?:مشاوره|وکیل)|"
    r"مشورت\s*با\s*(?:یک\s*)?وکیل|"
    r"(?:بهتر|بهتره|توصیه\s*می‌?کنم|لازم\s*است)[^.\n]{0,40}وکیل[^.\n]{0,20}(?:مشورت|مشاوره))"
)
_ARTICLE = re.compile(r"ماده\s*(?:ی|ٔ)?\s*\d+")


def check_naturalness(answer: str) -> Dict[str, Any]:
    text = (answer or "").translate(_DIGITS)
    headings = len(_HEADING_MD.findall(text)) + len(_HEADING_BOLD.findall(text)) + len(_HEADING_LABEL.findall(text))
    disclaimers = len(_DISCLAIMER.findall(text))
    has_article = bool(_ARTICLE.search(text))
    return {
        "headings_found": headings,
        "disclaimer_count": disclaimers,
        "no_forced_headings": headings == 0,
        "max_one_disclaimer": disclaimers <= 1,
        "has_article_citation": has_article,
    }


def extract_citations(body: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for row in body.get("statutory_basis") or []:
        if isinstance(row, dict):
            out.append({
                "law": row.get("law_name") or row.get("title"),
                "article": row.get("article_no") or row.get("article"),
            })
    return out


def ask(base_url: str, question: str, token: str, timeout: float) -> Dict[str, Any]:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(
        base_url.rstrip("/") + CHAT_PATH,
        data=json.dumps({"message": question}, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - URL is an explicit CLI arg
        return json.loads(resp.read().decode("utf-8"))


def main(argv: List[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Manual Smart Judge tone/abstention check")
    ap.add_argument("base_url", help="for example https://host (no path)")
    ap.add_argument("--out", help="write full JSON results here")
    ap.add_argument("--limit", type=int, default=0, help="only the first N questions")
    ap.add_argument("--timeout", type=float, default=120.0)
    ap.add_argument("--pause", type=float, default=1.0, help="seconds between requests")
    args = ap.parse_args(argv)

    token = os.environ.get(TOKEN_ENV, "")
    questions = json.loads(FIXTURE.read_text(encoding="utf-8"))["questions"]
    if args.limit:
        questions = questions[: args.limit]

    results: List[Dict[str, Any]] = []
    for q in questions:
        rec: Dict[str, Any] = {"id": q["id"], "topic": q["topic"], "question": q["question"]}
        try:
            body = ask(args.base_url, q["question"], token, args.timeout)
            citations = extract_citations(body)
            answer = str(body.get("reply") or "")
            rec.update({
                "answer": answer,
                "abstained": bool(body.get("abstained")),
                "abstention_reason": body.get("abstention_reason"),
                "citations": citations,
                "checklist": check_naturalness(answer),
            })
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            rec["error"] = type(exc).__name__ + ": " + str(exc)[:200]
        results.append(rec)
        print(rec["id"], rec["topic"], "abstained=%s" % rec.get("abstained"), rec.get("checklist") or rec.get("error"))
        time.sleep(max(0.0, args.pause))

    ok = [r for r in results if "checklist" in r]
    answered = [r for r in ok if not r["abstained"]]  # tone checks only make sense on real answers
    summary = {
        "total": len(results),
        "errors": len(results) - len(ok),
        "answered": len(answered),
        "abstained": sum(1 for r in ok if r["abstained"]),
        "no_forced_headings": sum(1 for r in answered if r["checklist"]["no_forced_headings"]),
        "max_one_disclaimer": sum(1 for r in answered if r["checklist"]["max_one_disclaimer"]),
        "has_article_citation": sum(1 for r in answered if r["checklist"]["has_article_citation"]),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if args.out:
        Path(args.out).write_text(
            json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
