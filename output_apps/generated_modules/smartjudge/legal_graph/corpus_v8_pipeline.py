"""Deterministic v8 500+ law bi-temporal ingestion, SimHash deduplication, and amendment DAG pipeline.

Pure offline stdlib module (zero network calls, zero mutation to ``./data/``) designed for scaling
the default pack legal corpus from ``v7b`` (60 laws) to ``v8`` (500+ consolidated laws, Supreme
Court unification rulings, Administrative Justice Court rulings, executive bylaws, circulars,
and advisory opinions).

Supports both raw JSONL legal documents (``roxira-chunker`` input shape) and pre-chunked Qdrant
JSONL records (``roxira-chunker export-qdrant-jsonl`` output shape).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence

from output_apps.generated_modules.smartjudge.authority_tiers import (
    AUTHORITY_TIER_1,
    AUTHORITY_TIER_2,
    STATUS_AMENDED,
    STATUS_ENACTED,
    STATUS_REPEALED,
)
from output_apps.generated_modules.smartjudge.legal_graph.akn_eli_bitemporal import (
    BitemporalValidity,
    build_akn_urn,
    detect_temporal_overlap,
    is_effective_at,
    parse_unit_urn,
)
from output_apps.generated_modules.smartjudge.persian_norm import normalize_persian_search

CORPUS_VERSION = "v8"
DEFAULT_PACK = "default-pack"
DEFAULT_HAMMING_THRESHOLD = 3
DEFAULT_BATCH_SIZE = 128

_PERSIAN_ARABIC_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_SAFE_SEGMENT_RE = re.compile(r"[^a-z0-9_-]+")
_SAFE_COLLECTION_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{2,63}$")
_DATE_RE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$")
_WORD_RE = re.compile(r"[\w]+", re.UNICODE)
_ARTICLE_NUM_RE = re.compile(r"(?:ماده|article|art)\s*(\d+)", re.IGNORECASE)
_UUIDV5_NAMESPACE_PREFIX = "roxira-corpus-v8"

DEFAULT_QDRANT_V120_PAYLOAD_INDEXES: tuple[tuple[str, str], ...] = (
    ("law_code", "keyword"),
    ("unit_urn", "keyword"),
    ("unit_key", "keyword"),
    ("article_number", "integer"),
    ("effective_from", "datetime"),
    ("effective_to", "datetime"),
    ("recorded_from", "datetime"),
    ("recorded_to", "datetime"),
    ("is_repealed", "bool"),
    ("source_type", "keyword"),
    ("authority_class", "keyword"),
    ("authority_tier", "integer"),
    ("authority_weight", "float"),
    ("non_binding", "bool"),
    ("content_sha256", "keyword"),
    ("corpus_version", "keyword"),
)


class CorpusValidationError(ValueError):
    """Raised when an input record fails strict fail-closed validation."""


class TemporalContradictionError(CorpusValidationError):
    """Raised on inverted, contradictory, or overlapping bi-temporal validity intervals."""


class AmendmentCycleError(CorpusValidationError):
    """Raised when an amendment or repeal edge introduces a cycle in the DAG."""


class AuthorityClass(str, Enum):
    """Strict 7-level legal authority hierarchy (highest to lowest)."""

    CONSTITUTION = "CONSTITUTION"
    STATUTE = "STATUTE"
    UNIFICATION_RULING = "UNIFICATION_RULING"
    ADMIN_COURT_RULING = "ADMIN_COURT_RULING"
    EXECUTIVE_BYLAW = "EXECUTIVE_BYLAW"
    CIRCULAR = "CIRCULAR"
    ADVISORY_OPINION = "ADVISORY_OPINION"


@dataclass(frozen=True)
class AuthoritySpec:
    authority_class: AuthorityClass
    rank: int
    weight: float
    coarse_tier: int
    non_binding: bool
    akn_doc_type: str
    source_tier: str


AUTHORITY_SPECS: dict[AuthorityClass, AuthoritySpec] = {
    AuthorityClass.CONSTITUTION: AuthoritySpec(
        authority_class=AuthorityClass.CONSTITUTION,
        rank=7,
        weight=1.00,
        coarse_tier=AUTHORITY_TIER_1,
        non_binding=False,
        akn_doc_type="constitution",
        source_tier="official",
    ),
    AuthorityClass.STATUTE: AuthoritySpec(
        authority_class=AuthorityClass.STATUTE,
        rank=6,
        weight=0.92,
        coarse_tier=AUTHORITY_TIER_1,
        non_binding=False,
        akn_doc_type="act",
        source_tier="official",
    ),
    AuthorityClass.UNIFICATION_RULING: AuthoritySpec(
        authority_class=AuthorityClass.UNIFICATION_RULING,
        rank=5,
        weight=0.88,
        coarse_tier=AUTHORITY_TIER_1,
        non_binding=False,
        akn_doc_type="unification_ruling",
        source_tier="official",
    ),
    AuthorityClass.ADMIN_COURT_RULING: AuthoritySpec(
        authority_class=AuthorityClass.ADMIN_COURT_RULING,
        rank=4,
        weight=0.78,
        coarse_tier=AUTHORITY_TIER_1,
        non_binding=False,
        akn_doc_type="admin_court_ruling",
        source_tier="official",
    ),
    AuthorityClass.EXECUTIVE_BYLAW: AuthoritySpec(
        authority_class=AuthorityClass.EXECUTIVE_BYLAW,
        rank=3,
        weight=0.68,
        coarse_tier=AUTHORITY_TIER_2,
        non_binding=False,
        akn_doc_type="bylaw",
        source_tier="secondary",
    ),
    AuthorityClass.CIRCULAR: AuthoritySpec(
        authority_class=AuthorityClass.CIRCULAR,
        rank=2,
        weight=0.55,
        coarse_tier=AUTHORITY_TIER_2,
        non_binding=False,
        akn_doc_type="circular",
        source_tier="secondary",
    ),
    AuthorityClass.ADVISORY_OPINION: AuthoritySpec(
        authority_class=AuthorityClass.ADVISORY_OPINION,
        rank=1,
        weight=0.40,
        coarse_tier=AUTHORITY_TIER_2,
        non_binding=True,
        akn_doc_type="advisory_opinion",
        source_tier="secondary",
    ),
}

_DOC_TYPE_ALIASES: dict[str, AuthorityClass] = {
    "constitution": AuthorityClass.CONSTITUTION,
    "constitutional_law": AuthorityClass.CONSTITUTION,
    "statute": AuthorityClass.STATUTE,
    "act": AuthorityClass.STATUTE,
    "law": AuthorityClass.STATUTE,
    "majlis_law": AuthorityClass.STATUTE,
    "consolidated_law": AuthorityClass.STATUTE,
    "unification_ruling": AuthorityClass.UNIFICATION_RULING,
    "supreme_court_unification": AuthorityClass.UNIFICATION_RULING,
    "precedent_unification": AuthorityClass.UNIFICATION_RULING,
    "admin_court_ruling": AuthorityClass.ADMIN_COURT_RULING,
    "administrative_court_ruling": AuthorityClass.ADMIN_COURT_RULING,
    "divan_ruling": AuthorityClass.ADMIN_COURT_RULING,
    "executive_bylaw": AuthorityClass.EXECUTIVE_BYLAW,
    "bylaw": AuthorityClass.EXECUTIVE_BYLAW,
    "regulation": AuthorityClass.EXECUTIVE_BYLAW,
    "decree": AuthorityClass.EXECUTIVE_BYLAW,
    "circular": AuthorityClass.CIRCULAR,
    "directive": AuthorityClass.CIRCULAR,
    "advisory_opinion": AuthorityClass.ADVISORY_OPINION,
    "advisory": AuthorityClass.ADVISORY_OPINION,
}

_MARKER_ORDER: tuple[tuple[AuthorityClass, tuple[str, ...]], ...] = (
    (AuthorityClass.CONSTITUTION, ("قانون اساسی", "constitution")),
    (
        AuthorityClass.UNIFICATION_RULING,
        ("وحدت رویه", "رای وحدت رویه", "رأی وحدت رویه", "هیات عمومی دیوان عالی", "هیأت عمومی دیوان عالی"),
    ),
    (
        AuthorityClass.ADMIN_COURT_RULING,
        ("دیوان عدالت اداری", "هیات عمومی دیوان عدالت", "هیأت عمومی دیوان عدالت"),
    ),
    (
        AuthorityClass.ADVISORY_OPINION,
        ("نظریه مشورتی", "اداره کل حقوقی قوه قضاییه", "اداره کل حقوقی قوه قضائیه"),
    ),
    (
        AuthorityClass.EXECUTIVE_BYLAW,
        ("آیین نامه", "ایین نامه", "تصویب نامه", "مصوبه هیات وزیران", "مصوبه هیئت وزیران"),
    ),
    (AuthorityClass.CIRCULAR, ("بخشنامه", "دستورالعمل")),
    (AuthorityClass.STATUTE, ("قانون",)),
)


def resolve_authority_class(
    *,
    doc_type: str | None = None,
    authority_class: str | None = None,
    title: str = "",
    issuer: str = "",
    text: str = "",
) -> AuthoritySpec:
    """Resolve explicit or marker-based legal authority class (fail closed on unknown)."""
    explicit_seen = False
    for candidate in (authority_class, doc_type):
        if candidate is None or not str(candidate).strip():
            continue
        explicit_seen = True
        raw = str(candidate).strip()
        upper = raw.upper()
        if upper in AuthorityClass.__members__:
            return AUTHORITY_SPECS[AuthorityClass[upper]]
        slug = re.sub(r"[\s-]+", "_", raw.lower())
        if slug in _DOC_TYPE_ALIASES:
            return AUTHORITY_SPECS[_DOC_TYPE_ALIASES[slug]]

    if explicit_seen:
        raise CorpusValidationError(
            f"Unable to classify authority hierarchy for explicit authority_class={authority_class!r}, doc_type={doc_type!r}"
        )

    header_blob = normalize_persian_search(" ".join([str(title or ""), str(issuer or "")])).replace("\u200c", " ")
    for auth_cls, markers in _MARKER_ORDER:
        for marker in markers:
            norm_marker = normalize_persian_search(marker).replace("\u200c", " ")
            if norm_marker and re.search(rf"(?<!\w){re.escape(norm_marker)}(?!\w)", header_blob):
                return AUTHORITY_SPECS[auth_cls]

    raise CorpusValidationError(
        f"Unable to classify authority hierarchy for doc_type={doc_type!r}, title={title!r}"
    )


def _norm_digits(value: str) -> str:
    return value.translate(_PERSIAN_ARABIC_DIGITS).strip()


def _sanitize_segment(raw: str, *, field_name: str) -> str:
    cleaned = _norm_digits(raw).lower()
    if ".." in cleaned or "\\" in cleaned:
        raise CorpusValidationError(f"Unsafe path sequence in {field_name}: {raw!r}")
    slug = _SAFE_SEGMENT_RE.sub("_", cleaned).strip("_-")
    if not slug:
        raise CorpusValidationError(f"Empty or invalid {field_name}: {raw!r}")
    return slug


def _jalali_to_gregorian(jy: int, jm: int, jd: int) -> date:
    """Convert a Jalali (Solar Hijri) calendar date to a Gregorian ``datetime.date``.

    Uses exact 33-year/2820-year Kazimierz/Borkowski arithmetic (stdlib only).
    """
    if not (1 <= jm <= 12):
        raise TemporalContradictionError(f"Invalid Jalali month: {jy:04d}-{jm:02d}-{jd:02d}")
    max_day = 31 if jm <= 6 else 30
    if not (1 <= jd <= max_day):
        raise TemporalContradictionError(f"Invalid Jalali day: {jy:04d}-{jm:02d}-{jd:02d}")
    if jm == 12 and jd == 30:
        # Validate Jalali leap year via Borkowski cycle remainder.
        breaks = (-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178)
        bl = len(breaks)
        jp = breaks[0]
        leap_j = -14
        jump = 0
        for i in range(1, bl):
            jm_b = breaks[i]
            jump = jm_b - jp
            if jy < jm_b:
                break
            leap_j = leap_j + (jump // 33) * 8 + (jump % 33) // 4
            jp = jm_b
        n = jy - jp
        if jump - n < 6:
            n = n - jump + ((jump + 4) // 33) * 33
        leap = (((n + 1) % 33) - 1) % 4
        if leap == -1:
            leap = 4
        if leap != 0:
            raise TemporalContradictionError(f"Non-leap Jalali year cannot have 12/30: {jy:04d}-{jm:02d}-{jd:02d}")

    jy += 1595
    days = -355668 + (365 * jy) + ((jy // 33) * 8) + (((jy % 33) + 3) // 4) + jd
    if jm < 7:
        days += (jm - 1) * 31
    else:
        days += ((jm - 7) * 30) + 186
    gy = 400 * (days // 146097)
    days %= 146097
    if days > 36524:
        days -= 1
        gy += 100 * (days // 36524)
        days %= 36524
        if days >= 365:
            days += 1
    gy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        gy += (days - 1) // 365
        days = (days - 1) % 365
    gd = days + 1
    sal_a = [0, 31, 29 if ((gy % 4 == 0 and gy % 100 != 0) or (gy % 400 == 0)) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    gm = 0
    while gm < 13 and gd > sal_a[gm]:
        gd -= sal_a[gm]
        gm += 1
    return date(gy, gm, gd)


def parse_legal_date(raw: str | date | None, *, field_name: str = "date") -> date | None:
    """Parse an ISO Gregorian date or Jalali ``YYYY/MM/DD`` date (1200..1599) into ``date``."""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    s = _norm_digits(str(raw))
    if not s:
        return None
    # Strip ISO time suffix if present (e.g., 2025-01-01T00:00:00Z).
    if "T" in s:
        s = s.split("T", 1)[0]
    m = _DATE_RE.match(s)
    if not m:
        raise TemporalContradictionError(f"Invalid {field_name} format: {raw!r}")
    year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if 1200 <= year <= 1599:
        return _jalali_to_gregorian(year, month, day)
    try:
        return date(year, month, day)
    except ValueError as exc:
        raise TemporalContradictionError(f"Invalid Gregorian {field_name}: {raw!r}") from exc


def parse_recorded_timestamp(raw: str | datetime | None, *, field_name: str = "recorded_from") -> datetime:
    """Parse a timezone-aware ISO-8601 timestamp (fail closed on naive or invalid)."""
    if raw is None:
        raise TemporalContradictionError(f"{field_name} is required")
    if isinstance(raw, datetime):
        dt = raw
    else:
        s = _norm_digits(str(raw))
        if not s:
            raise TemporalContradictionError(f"{field_name} must be non-empty")
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(s)
        except ValueError as exc:
            raise TemporalContradictionError(f"Invalid {field_name} timestamp: {raw!r}") from exc
    if dt.tzinfo is None:
        raise TemporalContradictionError(f"{field_name} must be timezone-aware: {raw!r}")
    return dt.astimezone(timezone.utc)


def compute_sha256_hex(normalized_text: str) -> str:
    return hashlib.sha256(normalized_text.encode("utf-8")).hexdigest()


def _shingle_tokens(normalized_text: str) -> list[str]:
    words = _WORD_RE.findall(normalized_text)
    if len(words) >= 5:
        bigrams = [f"{words[i]} {words[i + 1]}" for i in range(len(words) - 1)]
        return words + bigrams
    if words:
        return words
    compact = normalized_text.strip()
    if len(compact) >= 4:
        return [compact[i : i + 4] for i in range(len(compact) - 3)]
    return [compact] if compact else []


def compute_simhash64(normalized_text: str) -> int:
    """Deterministic 64-bit SimHash fingerprint using BLAKE2b (independent of PYTHONHASHSEED)."""
    shingles = _shingle_tokens(normalized_text)
    if not shingles:
        return 0
    weights = [0] * 64
    for shingle in shingles:
        digest = hashlib.blake2b(shingle.encode("utf-8"), digest_size=8).digest()
        h = int.from_bytes(digest, "big")
        for bit in range(64):
            if (h >> bit) & 1:
                weights[bit] += 1
            else:
                weights[bit] -= 1
    out = 0
    for bit, w in enumerate(weights):
        if w > 0:
            out |= 1 << bit
    return out


def hamming_distance64(a: int, b: int) -> int:
    """Bitwise Hamming distance between two 64-bit unsigned fingerprints."""
    return ((a ^ b) & ((1 << 64) - 1)).bit_count()


def deterministic_qdrant_point_id(
    *,
    canonical_urn: str,
    version_id: str,
    chunk_index: int,
    content_sha256: str,
) -> str:
    """Deterministic RFC 4122 UUIDv5 (version=5, variant=10xx) matching roxira-chunker style."""
    key = f"{_UUIDV5_NAMESPACE_PREFIX}\0{canonical_urn}\0{version_id}\0{chunk_index}\0{content_sha256}"
    digest = bytearray(hashlib.sha256(key.encode("utf-8")).digest()[:16])
    digest[6] = (digest[6] & 0x0F) | 0x50
    digest[8] = (digest[8] & 0x3F) | 0x80
    hx = digest.hex()
    return f"{hx[0:8]}-{hx[8:12]}-{hx[12:16]}-{hx[16:20]}-{hx[20:32]}"


def _extract_article_number(raw_number: Any, raw_label: Any) -> int | None:
    if isinstance(raw_number, int) and not isinstance(raw_number, bool) and raw_number >= 0:
        return raw_number
    if isinstance(raw_number, str):
        norm = _norm_digits(raw_number)
        if norm.isdigit():
            return int(norm)
    if isinstance(raw_label, str):
        norm_label = _norm_digits(raw_label)
        m = _ARTICLE_NUM_RE.search(norm_label)
        if m:
            return int(m.group(1))
    return None


def _canonicalize_ref_urn(raw_urn: str | None, *, field_name: str) -> str | None:
    if raw_urn is None:
        return None
    s = str(raw_urn).strip()
    if not s:
        return None
    try:
        return parse_unit_urn(s).canonical_urn
    except ValueError as exc:
        raise CorpusValidationError(f"Invalid {field_name}: {raw_urn!r}") from exc


def _build_unit_urn_and_key(
    *,
    raw_urn: str | None,
    pack: str,
    authority: AuthoritySpec,
    year_or_date: str | None,
    doc_number: str,
    version_date: str | None,
    article: str | None,
    paragraph: str | None,
    point: str | None,
) -> tuple[str, str]:
    """Return ``(canonical_urn, versionless_unit_key)``."""
    if raw_urn and str(raw_urn).strip():
        try:
            parsed = parse_unit_urn(str(raw_urn))
        except ValueError as exc:
            raise CorpusValidationError(f"Invalid unit_urn: {raw_urn!r}") from exc
        unit_key = build_akn_urn(
            pack=parsed.pack,
            doc_type=parsed.doc_type,
            year_or_date=parsed.year_or_date,
            doc_number=parsed.doc_number,
            version_date=None,
            article=parsed.article,
            paragraph=parsed.paragraph,
            point=parsed.point,
        )
        canonical = parsed.canonical_urn
        if version_date and not parsed.version_date:
            canonical = build_akn_urn(
                pack=parsed.pack,
                doc_type=parsed.doc_type,
                year_or_date=parsed.year_or_date,
                doc_number=parsed.doc_number,
                version_date=version_date,
                article=parsed.article,
                paragraph=parsed.paragraph,
                point=parsed.point,
            )
        return canonical, unit_key

    if not year_or_date:
        raise CorpusValidationError("Cannot assign canonical AKN/ELI URN without year_or_date or effective_from")
    norm_yod = _norm_digits(year_or_date).replace("/", "-")
    if "T" in norm_yod:
        norm_yod = norm_yod.split("T", 1)[0]
    safe_pack = _sanitize_segment(pack, field_name="pack")
    safe_num = _sanitize_segment(doc_number, field_name="doc_number")
    safe_art = _sanitize_segment(article, field_name="article") if article else None
    safe_para = _sanitize_segment(paragraph, field_name="paragraph") if paragraph else None
    safe_pt = _sanitize_segment(point, field_name="point") if point else None

    unit_key = build_akn_urn(
        pack=safe_pack,
        doc_type=authority.akn_doc_type,
        year_or_date=norm_yod,
        doc_number=safe_num,
        version_date=None,
        article=safe_art,
        paragraph=safe_para,
        point=safe_pt,
    )
    canonical = build_akn_urn(
        pack=safe_pack,
        doc_type=authority.akn_doc_type,
        year_or_date=norm_yod,
        doc_number=safe_num,
        version_date=version_date,
        article=safe_art,
        paragraph=safe_para,
        point=safe_pt,
    )
    return canonical, unit_key


@dataclass(frozen=True)
class NormalizedCorpusUnit:
    """Validated, canonicalized, deduplication-ready legal corpus unit for v8."""

    canonical_urn: str
    unit_key: str
    version_id: str
    law_code: str
    title: str
    breadcrumb: str
    article_number: int | None
    article_label: str | None
    clause_ref: str | None
    chunk_index: int
    text_display: str
    text_search_norm: str
    content_sha256: str
    simhash64: int
    authority: AuthoritySpec
    validity: BitemporalValidity
    is_repealed: bool
    authority_status: str
    amended_by_urn: str | None
    repealed_by_urn: str | None
    pack: str
    source: str | None
    issuer: str | None
    source_type: str
    point_id: str

    def to_qdrant_point(self) -> dict[str, Any]:
        return {
            "id": self.point_id,
            "payload": {
                "corpus_version": CORPUS_VERSION,
                "pack": self.pack,
                "law_code": self.law_code,
                "title": self.title,
                "breadcrumb": self.breadcrumb,
                "unit_urn": self.canonical_urn,
                "unit_key": self.unit_key,
                "version_id": self.version_id,
                "article_number": self.article_number,
                "article_label": self.article_label,
                "clause_ref": self.clause_ref,
                "chunk_index": self.chunk_index,
                "text_display": self.text_display,
                "text_search_norm": self.text_search_norm,
                "content_sha256": self.content_sha256,
                "simhash64": f"{self.simhash64:016x}",
                "authority_class": self.authority.authority_class.value,
                "authority_tier": self.authority.coarse_tier,
                "authority_rank": self.authority.rank,
                "authority_weight": self.authority.weight,
                "non_binding": self.authority.non_binding,
                "source_tier": self.authority.source_tier,
                "source_type": self.source_type,
                "source": self.source,
                "issuer": self.issuer,
                "effective_from": f"{self.validity.effective_from.isoformat()}T00:00:00Z",
                "effective_to": (
                    f"{self.validity.effective_to.isoformat()}T00:00:00Z"
                    if self.validity.effective_to is not None
                    else None
                ),
                "recorded_from": self.validity.recorded_from.isoformat().replace("+00:00", "Z"),
                "recorded_to": (
                    self.validity.recorded_to.isoformat().replace("+00:00", "Z")
                    if self.validity.recorded_to is not None
                    else None
                ),
                "is_repealed": self.is_repealed,
                "authority_status": self.authority_status,
                "amended_by_urn": self.amended_by_urn,
                "repealed_by_urn": self.repealed_by_urn,
            },
        }


def normalize_raw_record(
    raw: Mapping[str, Any],
    *,
    default_pack: str = DEFAULT_PACK,
    default_recorded_from: datetime | None = None,
) -> NormalizedCorpusUnit:
    """Validate and normalize either a raw document or a ``roxira-chunker`` Qdrant JSONL row."""
    if not isinstance(raw, Mapping):
        raise CorpusValidationError("Each JSONL record must be a JSON object")

    # Unwrap roxira-chunker export-qdrant-jsonl envelope {"id": ..., "payload": {...}}.
    data: Mapping[str, Any]
    if isinstance(raw.get("payload"), Mapping) and "normalized_text" in raw["payload"]:
        data = raw["payload"]
    else:
        data = raw

    text_display = str(
        data.get("text_display")
        if data.get("text_display") is not None
        else (data.get("text") if data.get("text") is not None else data.get("normalized_text", ""))
    )
    if not text_display.strip():
        raise CorpusValidationError("Record text must be non-empty")

    text_search_norm = normalize_persian_search(text_display)
    if not text_search_norm:
        raise CorpusValidationError("Normalized text must be non-empty")

    title = str(data.get("title") or data.get("law_name") or "").strip()
    issuer = str(data.get("issuer")).strip() if data.get("issuer") is not None else None
    source = str(data.get("source")).strip() if data.get("source") is not None else None
    breadcrumb = str(data.get("breadcrumb") or title).strip()

    authority = resolve_authority_class(
        doc_type=data.get("doc_type") or data.get("source_type"),
        authority_class=data.get("authority_class"),
        title=title,
        issuer=issuer or "",
        text=text_display,
    )

    law_code = str(
        data.get("law_code") or data.get("law_id") or data.get("doc_id") or data.get("id") or data.get("number") or ""
    ).strip()
    if not law_code:
        raise CorpusValidationError("Record requires law_code, law_id, doc_id, id, or number")

    effective_from = parse_legal_date(
        data.get("effective_from") or data.get("date"),
        field_name="effective_from",
    )
    if effective_from is None:
        raise TemporalContradictionError(f"effective_from (or date) is required for law_code={law_code!r}")

    effective_to = parse_legal_date(data.get("effective_to"), field_name="effective_to")
    if effective_to is not None and effective_to <= effective_from:
        raise TemporalContradictionError(
            f"effective_to ({effective_to}) must be strictly after effective_from ({effective_from}) for {law_code!r}"
        )

    rec_from_raw = data.get("recorded_from")
    recorded_from = (
        parse_recorded_timestamp(rec_from_raw, field_name="recorded_from")
        if rec_from_raw is not None
        else (default_recorded_from or datetime(2025, 1, 1, tzinfo=timezone.utc))
    )
    if recorded_from.tzinfo is None:
        raise TemporalContradictionError("default_recorded_from must be timezone-aware")

    rec_to_raw = data.get("recorded_to")
    recorded_to = (
        parse_recorded_timestamp(rec_to_raw, field_name="recorded_to")
        if rec_to_raw is not None
        else None
    )

    try:
        validity = BitemporalValidity(
            effective_from=effective_from,
            effective_to=effective_to,
            recorded_from=recorded_from,
            recorded_to=recorded_to,
        )
    except ValueError as exc:
        raise TemporalContradictionError(str(exc)) from exc

    article_number = _extract_article_number(data.get("article_number"), data.get("article_label"))
    article_label = str(data.get("article_label")).strip() if data.get("article_label") is not None else (
        f"ماده {article_number}" if article_number is not None else None
    )
    clause_ref = str(data.get("clause_ref")).strip() if data.get("clause_ref") is not None else None
    chunk_index_raw = data.get("chunk_index", 0)
    if isinstance(chunk_index_raw, bool) or not isinstance(chunk_index_raw, int) or chunk_index_raw < 0:
        raise CorpusValidationError(f"chunk_index must be a non-negative integer, got {chunk_index_raw!r}")

    raw_urn = data.get("unit_urn") or data.get("akn_urn") or data.get("eli_urn")
    pack = str(data.get("pack") or default_pack).strip() or default_pack
    version_date_raw = data.get("version_date")
    version_date = parse_legal_date(version_date_raw, field_name="version_date").isoformat() if version_date_raw else None
    year_or_date = str(data.get("year_or_date") or effective_from.isoformat())
    doc_number = str(data.get("number") or law_code)
    article_seg = str(article_number) if article_number is not None else None
    para_seg = clause_ref
    point_seg = str(data.get("point")).strip() if data.get("point") is not None else None

    canonical_urn, unit_key = _build_unit_urn_and_key(
        raw_urn=raw_urn,
        pack=pack,
        authority=authority,
        year_or_date=year_or_date,
        doc_number=doc_number,
        version_date=version_date,
        article=article_seg,
        paragraph=para_seg,
        point=point_seg,
    )

    amended_by_urn = _canonicalize_ref_urn(data.get("amended_by_urn"), field_name="amended_by_urn")
    repealed_by_urn = _canonicalize_ref_urn(data.get("repealed_by_urn"), field_name="repealed_by_urn")

    raw_status = str(data.get("amendment_status") or data.get("authority_status") or "").strip().lower()
    raw_repealed = data.get("is_repealed")
    if raw_repealed is not None and not isinstance(raw_repealed, bool):
        raise CorpusValidationError(f"is_repealed must be a boolean, got {raw_repealed!r}")
    is_repealed = bool(raw_repealed) or raw_status in ("repealed", "superseded", "obsolete")

    if repealed_by_urn and not is_repealed and effective_to is None:
        raise TemporalContradictionError(
            f"Record {canonical_urn} sets repealed_by_urn without is_repealed=True or effective_to"
        )
    if repealed_by_urn and repealed_by_urn == canonical_urn:
        raise AmendmentCycleError(f"Self-repeal cycle detected on {canonical_urn}")
    if amended_by_urn and amended_by_urn == canonical_urn:
        raise AmendmentCycleError(f"Self-amendment cycle detected on {canonical_urn}")

    if is_repealed:
        authority_status = STATUS_REPEALED
    elif raw_status == STATUS_AMENDED or amended_by_urn is not None:
        authority_status = STATUS_AMENDED
    else:
        authority_status = STATUS_ENACTED

    content_sha256 = compute_sha256_hex(text_search_norm)
    simhash64 = compute_simhash64(text_search_norm)
    version_id = str(data.get("version_id") or f"{effective_from.isoformat()}:{content_sha256[:12]}").strip()
    source_type = str(data.get("source_type") or authority.akn_doc_type).strip()

    point_id = deterministic_qdrant_point_id(
        canonical_urn=canonical_urn,
        version_id=version_id,
        chunk_index=chunk_index_raw,
        content_sha256=content_sha256,
    )

    return NormalizedCorpusUnit(
        canonical_urn=canonical_urn,
        unit_key=unit_key,
        version_id=version_id,
        law_code=law_code,
        title=title,
        breadcrumb=breadcrumb,
        article_number=article_number,
        article_label=article_label,
        clause_ref=clause_ref,
        chunk_index=chunk_index_raw,
        text_display=text_display,
        text_search_norm=text_search_norm,
        content_sha256=content_sha256,
        simhash64=simhash64,
        authority=authority,
        validity=validity,
        is_repealed=is_repealed,
        authority_status=authority_status,
        amended_by_urn=amended_by_urn,
        repealed_by_urn=repealed_by_urn,
        pack=pack,
        source=source,
        issuer=issuer,
        source_type=source_type,
        point_id=point_id,
    )


@dataclass(frozen=True)
class DuplicateRecord:
    dropped_urn: str
    matched_urn: str
    reason: str
    hamming_distance: int


class SimHashDeduplicator:
    """Exact SHA-256 + 64-bit banded SimHash near-duplicate detector.

    Uses 4 x 16-bit pigeonhole bands so lookups stay sub-linear for 500+ law corpora when
    ``hamming_threshold <= 3`` (falls back to full scan for thresholds > 3).
    Disjoint-interval amendments sharing the same ``unit_key`` are preserved so small wording
    amendments (e.g., changing a deadline number) are never mistakenly dropped as relay duplicates.
    """

    def __init__(self, hamming_threshold: int = DEFAULT_HAMMING_THRESHOLD) -> None:
        if hamming_threshold < 0 or hamming_threshold > 64:
            raise ValueError("hamming_threshold must be between 0 and 64")
        self.hamming_threshold = hamming_threshold
        self._exact_by_sha: dict[str, list[NormalizedCorpusUnit]] = {}
        self._bands: tuple[dict[int, list[NormalizedCorpusUnit]], ...] = (
            {},
            {},
            {},
            {},
        )
        self._all_seen: list[NormalizedCorpusUnit] = []
        self.duplicates: list[DuplicateRecord] = []

    @staticmethod
    def _band_keys(fp: int) -> tuple[int, int, int, int]:
        return (
            fp & 0xFFFF,
            (fp >> 16) & 0xFFFF,
            (fp >> 32) & 0xFFFF,
            (fp >> 48) & 0xFFFF,
        )

    @staticmethod
    def _is_disjoint_same_unit_amendment(a: NormalizedCorpusUnit, b: NormalizedCorpusUnit) -> bool:
        return a.unit_key == b.unit_key and not detect_temporal_overlap(a.validity, b.validity)

    def check_and_add(self, unit: NormalizedCorpusUnit) -> DuplicateRecord | None:
        """Return ``DuplicateRecord`` if dropped as duplicate, else register and return ``None``."""
        exact_matches = self._exact_by_sha.get(unit.content_sha256, ())
        for existing in exact_matches:
            if existing.unit_key == unit.unit_key and not detect_temporal_overlap(existing.validity, unit.validity):
                continue
            rec = DuplicateRecord(
                dropped_urn=unit.canonical_urn,
                matched_urn=existing.canonical_urn,
                reason="exact_sha256",
                hamming_distance=0,
            )
            self.duplicates.append(rec)
            return rec

        candidates: dict[int, NormalizedCorpusUnit] = {}
        if self.hamming_threshold <= 3:
            for band_idx, bkey in enumerate(self._band_keys(unit.simhash64)):
                for cand in self._bands[band_idx].get(bkey, ()):
                    candidates[id(cand)] = cand
        else:
            for cand in self._all_seen:
                candidates[id(cand)] = cand

        for existing in candidates.values():
            if self._is_disjoint_same_unit_amendment(existing, unit):
                continue
            dist = hamming_distance64(unit.simhash64, existing.simhash64)
            if dist <= self.hamming_threshold:
                rec = DuplicateRecord(
                    dropped_urn=unit.canonical_urn,
                    matched_urn=existing.canonical_urn,
                    reason="simhash_near_dup",
                    hamming_distance=dist,
                )
                self.duplicates.append(rec)
                return rec

        self._exact_by_sha.setdefault(unit.content_sha256, []).append(unit)
        if self.hamming_threshold <= 3:
            for band_idx, bkey in enumerate(self._band_keys(unit.simhash64)):
                self._bands[band_idx].setdefault(bkey, []).append(unit)
        self._all_seen.append(unit)
        return None


@dataclass(frozen=True)
class AmendmentEdge:
    source_urn: str
    target_urn: str
    relation: str  # "AMENDED_BY" | "REPEALED_BY"


@dataclass(frozen=True)
class AmendmentDag:
    nodes: frozenset[str]
    edges: tuple[AmendmentEdge, ...]
    outgoing: Mapping[str, tuple[AmendmentEdge, ...]]
    incoming: Mapping[str, tuple[AmendmentEdge, ...]]


def build_and_validate_amendment_dag(units: Sequence[NormalizedCorpusUnit]) -> AmendmentDag:
    """Build amendment/repeal DAG and fail closed on any cycle (direct or transitive)."""
    nodes: set[str] = set()
    edges: list[AmendmentEdge] = []
    outgoing_mut: dict[str, list[AmendmentEdge]] = {}
    incoming_mut: dict[str, list[AmendmentEdge]] = {}

    for u in units:
        nodes.add(u.canonical_urn)
        if u.amended_by_urn:
            nodes.add(u.amended_by_urn)
            edge = AmendmentEdge(source_urn=u.canonical_urn, target_urn=u.amended_by_urn, relation="AMENDED_BY")
            edges.append(edge)
            outgoing_mut.setdefault(edge.source_urn, []).append(edge)
            incoming_mut.setdefault(edge.target_urn, []).append(edge)
        if u.repealed_by_urn:
            nodes.add(u.repealed_by_urn)
            edge = AmendmentEdge(source_urn=u.canonical_urn, target_urn=u.repealed_by_urn, relation="REPEALED_BY")
            edges.append(edge)
            outgoing_mut.setdefault(edge.source_urn, []).append(edge)
            incoming_mut.setdefault(edge.target_urn, []).append(edge)

    # 3-color iterative DFS cycle check: 0=unvisited, 1=visiting, 2=done.
    color: dict[str, int] = {}
    for start in sorted(nodes):
        if color.get(start, 0) != 0:
            continue
        stack: list[tuple[str, int]] = [(start, 0)]
        path: list[str] = [start]
        color[start] = 1
        while stack:
            node, idx = stack[-1]
            adj = outgoing_mut.get(node, ())
            if idx < len(adj):
                stack[-1] = (node, idx + 1)
                nxt = adj[idx].target_urn
                state = color.get(nxt, 0)
                if state == 1:
                    cycle_start = path.index(nxt)
                    cycle = " -> ".join(path[cycle_start:] + [nxt])
                    raise AmendmentCycleError(f"Amendment/repeal cycle detected: {cycle}")
                if state == 0:
                    color[nxt] = 1
                    path.append(nxt)
                    stack.append((nxt, 0))
            else:
                color[node] = 2
                path.pop()
                stack.pop()

    return AmendmentDag(
        nodes=frozenset(nodes),
        edges=tuple(edges),
        outgoing={k: tuple(v) for k, v in outgoing_mut.items()},
        incoming={k: tuple(v) for k, v in incoming_mut.items()},
    )


def validate_no_temporal_contradictions(units: Sequence[NormalizedCorpusUnit]) -> None:
    """Fail closed if any two chunks of the same ``(unit_key, chunk_index)`` overlap in bi-temporal space."""
    grouped: dict[tuple[str, int], list[NormalizedCorpusUnit]] = {}
    for u in units:
        grouped.setdefault((u.unit_key, u.chunk_index), []).append(u)

    for (unit_key, chunk_idx), group in grouped.items():
        if len(group) < 2:
            continue
        ordered = sorted(group, key=lambda x: (x.validity.effective_from, x.validity.recorded_from, x.version_id))
        for i in range(len(ordered)):
            for j in range(i + 1, len(ordered)):
                a, b = ordered[i], ordered[j]
                if detect_temporal_overlap(a.validity, b.validity):
                    raise TemporalContradictionError(
                        f"Overlapping active bi-temporal versions for {unit_key} (chunk {chunk_idx}): "
                        f"{a.version_id} [{a.validity.effective_from}, {a.validity.effective_to}) vs "
                        f"{b.version_id} [{b.validity.effective_from}, {b.validity.effective_to})"
                    )


def resolve_point_in_time(
    units: Sequence[NormalizedCorpusUnit],
    *,
    as_of_date: date | str,
    recorded_as_of: datetime | None = None,
    include_repealed: bool = False,
) -> list[NormalizedCorpusUnit]:
    """Return active corpus units at ``as_of_date`` ranked by authority hierarchy (fail closed on conflict)."""
    target_date = parse_legal_date(as_of_date, field_name="as_of_date")
    if target_date is None:
        raise TemporalContradictionError("as_of_date is required")
    tx_time = recorded_as_of or datetime.now(timezone.utc)
    if tx_time.tzinfo is None:
        raise TemporalContradictionError("recorded_as_of must be timezone-aware")

    picked: dict[tuple[str, int], NormalizedCorpusUnit] = {}
    for u in units:
        if not is_effective_at(u.validity, valid_at=target_date, as_of=tx_time):
            continue
        if u.is_repealed and not include_repealed:
            # Globally repealed (effective_to=None) or already past effective_to are excluded.
            # Records strictly before their effective_to date are still pre-repeal historical law.
            if u.validity.effective_to is None or target_date >= u.validity.effective_to:
                continue
        key = (u.unit_key, u.chunk_index)
        if key in picked:
            prev = picked[key]
            raise TemporalContradictionError(
                f"Duplicate active versions for {u.unit_key} (chunk {u.chunk_index}) at {target_date}: "
                f"{prev.version_id} and {u.version_id}"
            )
        picked[key] = u

    return sorted(
        picked.values(),
        key=lambda u: (-u.authority.weight, -u.authority.rank, u.unit_key, u.chunk_index),
    )


def build_qdrant_upsert_batches(
    units: Sequence[NormalizedCorpusUnit],
    *,
    batch_size: int = DEFAULT_BATCH_SIZE,
) -> list[dict[str, Any]]:
    """Build deterministic Qdrant v1.20.2 ``PUT /collections/{name}/points`` batch payloads."""
    if batch_size < 1:
        raise ValueError("batch_size must be >= 1")
    ordered = sorted(units, key=lambda u: (u.point_id, u.unit_key, u.chunk_index))
    batches: list[dict[str, Any]] = []
    for start in range(0, len(ordered), batch_size):
        chunk = ordered[start : start + batch_size]
        batches.append({"points": [u.to_qdrant_point() for u in chunk]})
    return batches


def _validate_collection_name(name: str, *, field_name: str) -> str:
    if not _SAFE_COLLECTION_RE.match(name):
        raise CorpusValidationError(f"Invalid Qdrant {field_name}: {name!r}")
    return name


def plan_alias_swap(
    *,
    alias_name: str,
    target_collection: str,
    previous_collection: str | None,
    point_count: int,
    min_points: int = 1,
    validation_errors: int = 0,
) -> dict[str, Any]:
    """Generate a fail-closed atomic Qdrant v1.20.2 ``POST /collections/aliases`` swap plan."""
    alias = _validate_collection_name(alias_name, field_name="alias_name")
    target = _validate_collection_name(target_collection, field_name="target_collection")
    prev = _validate_collection_name(previous_collection, field_name="previous_collection") if previous_collection else None

    if prev == target:
        raise CorpusValidationError(f"Refusing no-op alias swap onto identical collection {target!r}")
    if validation_errors > 0:
        raise CorpusValidationError(f"Refusing alias swap with {validation_errors} validation errors")
    if point_count < min_points:
        raise CorpusValidationError(f"Refusing alias swap: point_count={point_count} < min_points={min_points}")

    actions: list[dict[str, Any]] = []
    if prev is not None:
        actions.append({"delete_alias": {"alias_name": alias}})
    actions.append({"create_alias": {"collection_name": target, "alias_name": alias}})

    rollback_actions: list[dict[str, Any]] = []
    if prev is not None:
        rollback_actions = [
            {"delete_alias": {"alias_name": alias}},
            {"create_alias": {"collection_name": prev, "alias_name": alias}},
        ]

    return {
        "dry_run": True,
        "endpoint": "POST /collections/aliases",
        "alias_name": alias,
        "previous_collection": prev,
        "target_collection": target,
        "point_count": point_count,
        "min_points": min_points,
        "payload_indexes": [
            {"field_name": field_name, "field_schema": field_schema}
            for field_name, field_schema in DEFAULT_QDRANT_V120_PAYLOAD_INDEXES
        ],
        "swap_request": {"actions": actions},
        "rollback_request": {"actions": rollback_actions} if rollback_actions else None,
    }


def iter_jsonl_records(input_path: Path) -> Iterator[tuple[int, dict[str, Any]]]:
    """Stream JSONL records lazily line-by-line (never loads full 500+ law corpus into memory)."""
    with input_path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise CorpusValidationError(f"{input_path}:{line_no}: invalid JSON: {exc}") from exc
            if not isinstance(parsed, dict):
                raise CorpusValidationError(f"{input_path}:{line_no}: expected JSON object")
            yield line_no, parsed


def assert_not_under_data_dir(path: Path) -> None:
    """Protect immutable ``./data/`` directories from any write operation."""
    resolved = path.resolve()
    parts = [p.lower() for p in resolved.parts]
    if "data" in parts:
        raise CorpusValidationError(f"Refusing to write inside immutable data/ directory: {resolved}")


@dataclass
class PipelineResult:
    accepted: list[NormalizedCorpusUnit] = field(default_factory=list)
    duplicates: list[DuplicateRecord] = field(default_factory=list)
    dag: AmendmentDag | None = None
    batches: list[dict[str, Any]] = field(default_factory=list)
    stats: dict[str, Any] = field(default_factory=dict)


def run_pipeline(
    records: Sequence[Mapping[str, Any]] | Iterator[Mapping[str, Any]],
    *,
    default_pack: str = DEFAULT_PACK,
    default_recorded_from: datetime | None = None,
    hamming_threshold: int = DEFAULT_HAMMING_THRESHOLD,
    batch_size: int = DEFAULT_BATCH_SIZE,
) -> PipelineResult:
    """Run full streaming validation, deduplication, DAG check, overlap check, and batch planning."""
    dedup = SimHashDeduplicator(hamming_threshold=hamming_threshold)
    accepted: list[NormalizedCorpusUnit] = []
    input_count = 0

    for raw in records:
        input_count += 1
        unit = normalize_raw_record(
            raw,
            default_pack=default_pack,
            default_recorded_from=default_recorded_from,
        )
        if dedup.check_and_add(unit) is None:
            accepted.append(unit)

    validate_no_temporal_contradictions(accepted)
    dag = build_and_validate_amendment_dag(accepted)
    batches = build_qdrant_upsert_batches(accepted, batch_size=batch_size)

    by_authority: dict[str, int] = {}
    repealed_count = 0
    for u in accepted:
        key = u.authority.authority_class.value
        by_authority[key] = by_authority.get(key, 0) + 1
        if u.is_repealed:
            repealed_count += 1

    stats = {
        "corpus_version": CORPUS_VERSION,
        "input_count": input_count,
        "accepted_count": len(accepted),
        "duplicate_count": len(dedup.duplicates),
        "exact_duplicate_count": sum(1 for d in dedup.duplicates if d.reason == "exact_sha256"),
        "simhash_duplicate_count": sum(1 for d in dedup.duplicates if d.reason == "simhash_near_dup"),
        "repealed_count": repealed_count,
        "dag_node_count": len(dag.nodes),
        "dag_edge_count": len(dag.edges),
        "batch_count": len(batches),
        "authority_counts": dict(sorted(by_authority.items())),
    }
    return PipelineResult(
        accepted=accepted,
        duplicates=dedup.duplicates,
        dag=dag,
        batches=batches,
        stats=stats,
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic v8 500+ law bi-temporal ingestion, SimHash dedup & alias-swap planner"
    )
    parser.add_argument("--input", required=True, type=Path, help="Read-only input JSONL path")
    parser.add_argument("--output-dir", type=Path, default=None, help="Optional output directory (never under ./data/)")
    parser.add_argument("--alias", default="smartjudge_laws_live", help="Target Qdrant live alias")
    parser.add_argument("--target-collection", default="smartjudge_laws_v8", help="New Qdrant collection name")
    parser.add_argument("--previous-collection", default=None, help="Existing collection name behind alias")
    parser.add_argument("--min-points", type=int, default=1, help="Minimum accepted points before allowing alias swap")
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE, help="Qdrant upsert batch size")
    parser.add_argument("--hamming-threshold", type=int, default=DEFAULT_HAMMING_THRESHOLD, help="64-bit SimHash threshold")
    parser.add_argument("--as-of", default=None, help="Optional point-in-time resolution date (ISO or Jalali)")
    parser.add_argument("--dry-run", action="store_true", default=True, help="Plan only without writing live Qdrant (default)")
    parser.add_argument("--write-plan", action="store_true", default=False, help="Write JSON plan artifacts to --output-dir")
    args = parser.parse_args(argv)

    def _stream() -> Iterator[dict[str, Any]]:
        for _, rec in iter_jsonl_records(args.input):
            yield rec

    result = run_pipeline(
        _stream(),
        hamming_threshold=args.hamming_threshold,
        batch_size=args.batch_size,
    )
    swap_plan = plan_alias_swap(
        alias_name=args.alias,
        target_collection=args.target_collection,
        previous_collection=args.previous_collection,
        point_count=len(result.accepted),
        min_points=args.min_points,
        validation_errors=0,
    )
    summary: dict[str, Any] = {
        "dry_run": True,
        "stats": result.stats,
        "alias_swap_plan": swap_plan,
    }
    if args.as_of:
        active = resolve_point_in_time(result.accepted, as_of_date=args.as_of)
        summary["as_of_date"] = str(args.as_of)
        summary["as_of_active_count"] = len(active)

    if args.write_plan:
        if args.output_dir is None:
            raise CorpusValidationError("--output-dir is required when --write-plan is specified")
        assert_not_under_data_dir(args.output_dir)
        args.output_dir.mkdir(parents=True, exist_ok=True)
        (args.output_dir / "v8_summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        with (args.output_dir / "v8_qdrant_batches.jsonl").open("w", encoding="utf-8") as out_fh:
            for batch in result.batches:
                out_fh.write(json.dumps(batch, ensure_ascii=False) + "\n")

    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
