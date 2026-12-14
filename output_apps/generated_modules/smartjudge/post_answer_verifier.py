"""Deterministic post-answer verifier for Smart Judge v2 (T246 / #985).

Checks temporal validity (as_of / repealed), explicit citations to REPEALED laws
even when mixed with valid chunks, Persian/Arabic-Indic article reference grounding,
numeric/duration/fraction grounding, phantom citations, and Tier 1/2 source authority
without network or LLM calls.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from output_apps.generated_modules.smartjudge.abstention_gate import (
    deterministic_citation_check,
    filter_by_as_of,
    norm,
)
from output_apps.generated_modules.smartjudge.authority_tiers import (
    STATUS_REPEALED,
    has_authoritative_chunk,
    resolve_chunk_status,
)

_DIGIT_TRANS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_NUMBER_OR_FRACTION_RE = re.compile(r"\d+(?:[./]\d+)?")
# Matches Persian/Arabic article references such as: "ماده ۱۰", "ماده‌ی 10", "ماده 10 مکرر", "مواد 10 و 11"
_SINGLE_ARTICLE_REF_RE = re.compile(r"(?:^|[^\w\u0600-\u06FF])ماده(?:‌|‍|ٔ|ی|‌ی|\s)*\s*(\d+)")
_PLURAL_ARTICLES_HEAD_RE = re.compile(
    r"(?:^|[^\w\u0600-\u06FF])مواد\s+(\d+(?:\s*(?:و|،|,|تا|-|–)\s*\d+)*)"
)


def _norm_digits(text: Any) -> str:
    return norm(text).translate(_DIGIT_TRANS)


def _extract_article_number(raw: Any) -> str:
    if raw is None:
        return ""
    normalized = _norm_digits(raw)
    m = re.search(r"\d+", normalized)
    return m.group(0) if m else ""


def _extract_article_references(text: str) -> List[str]:
    """Extract ordered, deduplicated article numbers referenced via ماده/مواد in text."""
    normalized = _norm_digits(text)
    seen: Set[str] = set()
    out: List[str] = []

    def _push(num: str) -> None:
        if num and num not in seen:
            seen.add(num)
            out.append(num)

    for m in _SINGLE_ARTICLE_REF_RE.finditer(normalized):
        _push(m.group(1))
    for m in _PLURAL_ARTICLES_HEAD_RE.finditer(normalized):
        for num in re.findall(r"\d+", m.group(1)):
            _push(num)
    return out


def _article_number_set_from_chunks(chunks: Sequence[Dict[str, Any]]) -> Set[str]:
    nums: Set[str] = set()
    for c in chunks:
        if not isinstance(c, dict):
            continue
        for key in ("article_no", "article"):
            n = _extract_article_number(c.get(key))
            if n:
                nums.add(n)
        for key in ("text", "summary", "content", "title"):
            val = c.get(key)
            if val:
                nums.update(_extract_article_references(str(val)))
    return nums


def _chunk_law_art_pairs(chunks: Sequence[Dict[str, Any]]) -> Set[Tuple[str, str]]:
    pairs: Set[Tuple[str, str]] = set()
    for c in chunks:
        if not isinstance(c, dict):
            continue
        law = _norm_digits(c.get("law_name") or c.get("title") or "")
        art = _extract_article_number(c.get("article_no") or c.get("article") or "")
        if law and art:
            pairs.add((law, art))
    return pairs


@dataclass
class VerificationResult:
    passed: bool
    action: str  # "pass" | "regenerate_quote_only" | "abstain"
    reasons: List[str] = field(default_factory=list)
    phantom_citations: List[Dict[str, Any]] = field(default_factory=list)
    repealed_or_out_of_date: List[Dict[str, Any]] = field(default_factory=list)
    cited_repealed_laws: List[Dict[str, Any]] = field(default_factory=list)
    phantom_article_references: List[str] = field(default_factory=list)
    ungrounded_numbers: List[str] = field(default_factory=list)
    has_authoritative_source: bool = True

    def to_sse_event(self) -> Dict[str, Any]:
        return {
            "event": "verification",
            "data": {
                "passed": self.passed,
                "action": self.action,
                "reasons": list(self.reasons),
                "phantom_citations_count": len(self.phantom_citations),
                "repealed_or_out_of_date_count": len(self.repealed_or_out_of_date),
                "cited_repealed_laws_count": len(self.cited_repealed_laws),
                "phantom_article_references": list(self.phantom_article_references),
                "ungrounded_numbers": list(self.ungrounded_numbers),
                "has_authoritative_source": self.has_authoritative_source,
            },
        }


def _extract_normalized_numbers(text: str) -> List[str]:
    normalized = _norm_digits(text)
    seen: set = set()
    out: List[str] = []
    for match in _NUMBER_OR_FRACTION_RE.findall(normalized):
        if match not in seen:
            seen.add(match)
            out.append(match)
    return out


def _chunk_corpus_text(chunks: Sequence[Dict[str, Any]]) -> str:
    parts: List[str] = []
    for c in chunks:
        if not isinstance(c, dict):
            continue
        for key in ("text", "summary", "content", "title", "law_name", "article_no", "article", "number", "date"):
            val = c.get(key)
            if val is not None:
                parts.append(_norm_digits(val))
    return " ".join(parts)


def verify_post_answer(
    answer_text: str,
    retrieved_chunks: Sequence[Dict[str, Any]],
    *,
    cited_items: Optional[Sequence[Dict[str, Any]]] = None,
    as_of_date: Optional[str] = None,
    require_authoritative: bool = True,
) -> VerificationResult:
    """Deterministically verify an answer against retrieved chunks."""
    reasons: List[str] = []
    phantom_citations: List[Dict[str, Any]] = []
    repealed_or_out_of_date: List[Dict[str, Any]] = []
    cited_repealed_laws: List[Dict[str, Any]] = []
    phantom_article_references: List[str] = []
    ungrounded_numbers: List[str] = []

    valid_chunks = filter_by_as_of(retrieved_chunks, as_of_date=as_of_date)
    valid_ids = {id(c) for c in valid_chunks}

    for c in retrieved_chunks:
        if not isinstance(c, dict):
            continue
        if resolve_chunk_status(c) == STATUS_REPEALED or id(c) not in valid_ids:
            repealed_or_out_of_date.append(dict(c))

    if repealed_or_out_of_date and not valid_chunks:
        reasons.append("repealed_or_out_of_date")

    has_auth = has_authoritative_chunk(valid_chunks) if valid_chunks else False
    if require_authoritative and not has_auth:
        reasons.append("no_authoritative_source")

    valid_pairs = _chunk_law_art_pairs(valid_chunks)
    repealed_pairs = _chunk_law_art_pairs(repealed_or_out_of_date)
    valid_article_nos = _article_number_set_from_chunks(valid_chunks)
    repealed_article_nos = {
        _extract_article_number(c.get("article_no") or c.get("article") or "")
        for c in repealed_or_out_of_date
        if isinstance(c, dict)
    }
    repealed_article_nos.discard("")

    seen_repealed_keys: Set[Tuple[str, str]] = set()

    def _record_repealed(law_name: str, article_no: str, source: str) -> None:
        key = (_norm_digits(law_name), _extract_article_number(article_no))
        if key not in seen_repealed_keys:
            seen_repealed_keys.add(key)
            cited_repealed_laws.append({"law_name": law_name, "article_no": article_no, "source": source})
        if "cited_repealed_law" not in reasons:
            reasons.append("cited_repealed_law")

    if cited_items:
        _valid, dropped, unofficial_alone = deterministic_citation_check(cited_items, valid_chunks)
        phantom_citations.extend(dropped)
        if dropped:
            reasons.append("phantom_citation")
        if unofficial_alone and require_authoritative and "no_authoritative_source" not in reasons:
            reasons.append("unofficial_only_citation")

        for item in dropped:
            c_law_raw = str(item.get("law_name") or item.get("law") or item.get("title") or "")
            c_art_raw = str(item.get("article_no") or item.get("article") or item.get("number") or "")
            c_law = _norm_digits(c_law_raw)
            c_art = _extract_article_number(c_art_raw)
            if (c_law, c_art) in repealed_pairs and (c_law, c_art) not in valid_pairs:
                _record_repealed(c_law_raw, c_art or c_art_raw, "cited_items")

    norm_answer = _norm_digits(answer_text)
    referenced_articles = _extract_article_references(answer_text)
    for art_no in referenced_articles:
        matched_repealed_law = False
        for rc in repealed_or_out_of_date:
            r_art = _extract_article_number(rc.get("article_no") or rc.get("article") or "")
            r_law_raw = str(rc.get("law_name") or rc.get("title") or "")
            r_law = _norm_digits(r_law_raw)
            if r_art == art_no and r_law and r_law in norm_answer and (r_law, r_art) not in valid_pairs:
                _record_repealed(r_law_raw, art_no, "answer_text")
                matched_repealed_law = True
        if matched_repealed_law:
            continue

        if art_no in repealed_article_nos and art_no not in valid_article_nos:
            rc_match = next(
                (
                    rc for rc in repealed_or_out_of_date
                    if _extract_article_number(rc.get("article_no") or rc.get("article") or "") == art_no
                ),
                {},
            )
            _record_repealed(str(rc_match.get("law_name") or rc_match.get("title") or ""), art_no, "answer_text")
            continue

        if art_no not in valid_article_nos:
            phantom_article_references.append(art_no)

    if phantom_article_references:
        reasons.append("phantom_article_reference")

    corpus = _chunk_corpus_text(valid_chunks)
    for num in _extract_normalized_numbers(answer_text):
        if num not in corpus:
            ungrounded_numbers.append(num)
    if ungrounded_numbers:
        reasons.append("ungrounded_number")

    passed = len(reasons) == 0
    if passed:
        action = "pass"
    elif (
        "no_authoritative_source" in reasons
        or "repealed_or_out_of_date" in reasons
        or "cited_repealed_law" in reasons
    ):
        action = "abstain"
    else:
        action = "regenerate_quote_only"

    return VerificationResult(
        passed=passed,
        action=action,
        reasons=reasons,
        phantom_citations=phantom_citations,
        repealed_or_out_of_date=repealed_or_out_of_date,
        cited_repealed_laws=cited_repealed_laws,
        phantom_article_references=phantom_article_references,
        ungrounded_numbers=ungrounded_numbers,
        has_authoritative_source=has_auth,
    )
