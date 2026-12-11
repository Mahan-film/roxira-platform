"""Deterministic AKN 3.1 / ELI unit_urn parser and bi-temporal validity schema.

Pure offline module (zero network or paid API calls) for Smart Judge legal graph units.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Literal, Sequence

_PERSIAN_ARABIC_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")

_AKN_SLASH_RE = re.compile(
    r"^/akn/(?P<pack>[a-z0-9_-]+)/(?P<doc_type>[a-z0-9_-]+)/(?P<year_or_date>\d{4}(?:-\d{2}-\d{2})?)/(?P<doc_num>[a-z0-9_-]+)"
    r"(?:/(?P<lang>[a-z]{2,3})(?:@(?P<version>\d{4}-\d{2}-\d{2}))?)?"
    r"(?:/(?P<manifestation>[a-z0-9_-]+))?"
    r"(?:#(?P<fragment>[a-z0-9_.-]+))?$"
)

_AKN_URN_RE = re.compile(
    r"^urn:lex:(?P<pack>[a-z0-9_-]+):(?P<doc_type>[a-z0-9_-]+):(?P<year_or_date>\d{4}(?:-\d{2}-\d{2})?):(?P<doc_num>[a-z0-9_-]+)"
    r"(?:@(?P<version>\d{4}-\d{2}-\d{2}))?"
    r"(?:!(?P<fragment>[a-z0-9_.-]+))?$"
)

_ELI_RE = re.compile(
    r"^(?:https?://[^/]+)?/?eli/(?P<pack>[a-z0-9_-]+)/(?P<doc_type>[a-z0-9_-]+)/(?P<year_or_date>\d{4}(?:/\d{2}/\d{2})?)/(?P<doc_num>[a-z0-9_-]+)"
    r"(?P<tail>(?:/[a-z0-9_.-]+)*)$"
)


def _normalise_digits(raw: str) -> str:
    return raw.translate(_PERSIAN_ARABIC_DIGITS).strip()


def _parse_fragment(fragment: str | None) -> tuple[str | None, str | None, str | None]:
    if not fragment:
        return None, None, None
    article = paragraph = point = None
    for part in fragment.split("__"):
        if part.startswith("art_"):
            article = part[4:] or None
        elif part.startswith("para_"):
            paragraph = part[5:] or None
        elif part.startswith("point_") or part.startswith("cl_"):
            point = part.split("_", 1)[1] or None
    return article, paragraph, point


@dataclass(frozen=True)
class ParsedUnitUrn:
    scheme: Literal["akn", "eli"]
    pack: str
    doc_type: str
    year_or_date: str
    doc_number: str
    language: str | None = None
    version_date: str | None = None
    article: str | None = None
    paragraph: str | None = None
    point: str | None = None
    canonical_urn: str = ""


def build_akn_urn(
    *,
    pack: str,
    doc_type: str,
    year_or_date: str,
    doc_number: str,
    version_date: str | None = None,
    article: str | None = None,
    paragraph: str | None = None,
    point: str | None = None,
) -> str:
    base = (
        f"urn:lex:{pack.lower()}:{doc_type.lower()}:"
        f"{_normalise_digits(year_or_date).replace('/', '-')}:{_normalise_digits(doc_number).lower()}"
    )
    if version_date:
        base += f"@{_normalise_digits(version_date)}"
    parts: list[str] = []
    if article:
        parts.append(f"art_{_normalise_digits(article).lower()}")
    if paragraph:
        parts.append(f"para_{_normalise_digits(paragraph).lower()}")
    if point:
        parts.append(f"point_{_normalise_digits(point).lower()}")
    if parts:
        base += "!" + "__".join(parts)
    return base


def parse_unit_urn(raw_urn: str) -> ParsedUnitUrn:
    """Parse an AKN 3.1 slash/URN or ELI URI into a canonical ParsedUnitUrn."""
    if not isinstance(raw_urn, str) or not raw_urn.strip():
        raise ValueError("unit_urn must be a non-empty string")
    cleaned = _normalise_digits(raw_urn).lower()
    if ".." in cleaned or "\\" in cleaned or any(ch.isspace() for ch in cleaned):
        raise ValueError(f"Unsafe or malformed unit_urn: {raw_urn!r}")

    m_slash = _AKN_SLASH_RE.match(cleaned)
    if m_slash:
        art, para, pt = _parse_fragment(m_slash.group("fragment"))
        canonical = build_akn_urn(
            pack=m_slash.group("pack"),
            doc_type=m_slash.group("doc_type"),
            year_or_date=m_slash.group("year_or_date"),
            doc_number=m_slash.group("doc_num"),
            version_date=m_slash.group("version"),
            article=art,
            paragraph=para,
            point=pt,
        )
        return ParsedUnitUrn(
            scheme="akn",
            pack=m_slash.group("pack"),
            doc_type=m_slash.group("doc_type"),
            year_or_date=m_slash.group("year_or_date"),
            doc_number=m_slash.group("doc_num"),
            language=m_slash.group("lang"),
            version_date=m_slash.group("version"),
            article=art,
            paragraph=para,
            point=pt,
            canonical_urn=canonical,
        )

    m_urn = _AKN_URN_RE.match(cleaned)
    if m_urn:
        art, para, pt = _parse_fragment(m_urn.group("fragment"))
        canonical = build_akn_urn(
            pack=m_urn.group("pack"),
            doc_type=m_urn.group("doc_type"),
            year_or_date=m_urn.group("year_or_date"),
            doc_number=m_urn.group("doc_num"),
            version_date=m_urn.group("version"),
            article=art,
            paragraph=para,
            point=pt,
        )
        return ParsedUnitUrn(
            scheme="akn",
            pack=m_urn.group("pack"),
            doc_type=m_urn.group("doc_type"),
            year_or_date=m_urn.group("year_or_date"),
            doc_number=m_urn.group("doc_num"),
            version_date=m_urn.group("version"),
            article=art,
            paragraph=para,
            point=pt,
            canonical_urn=canonical,
        )

    m_eli = _ELI_RE.match(cleaned)
    if m_eli:
        tail_parts = [p for p in (m_eli.group("tail") or "").split("/") if p]
        art = para = pt = lang = None
        for seg in tail_parts:
            if seg.startswith("art_"):
                art = seg[4:] or None
            elif seg.startswith("para_"):
                para = seg[5:] or None
            elif seg.startswith("point_") or seg.startswith("cl_"):
                pt = seg.split("_", 1)[1] or None
            elif re.fullmatch(r"[a-z]{2,3}", seg):
                lang = seg
        yod = m_eli.group("year_or_date").replace("/", "-")
        canonical = build_akn_urn(
            pack=m_eli.group("pack"),
            doc_type=m_eli.group("doc_type"),
            year_or_date=yod,
            doc_number=m_eli.group("doc_num"),
            article=art,
            paragraph=para,
            point=pt,
        )
        return ParsedUnitUrn(
            scheme="eli",
            pack=m_eli.group("pack"),
            doc_type=m_eli.group("doc_type"),
            year_or_date=yod,
            doc_number=m_eli.group("doc_num"),
            language=lang,
            article=art,
            paragraph=para,
            point=pt,
            canonical_urn=canonical,
        )

    raise ValueError(f"Unrecognized AKN 3.1 / ELI unit_urn: {raw_urn!r}")


@dataclass(frozen=True)
class BitemporalValidity:
    """Half-open [from, to) bi-temporal validity interval."""

    effective_from: date
    effective_to: date | None
    recorded_from: datetime
    recorded_to: datetime | None = None

    def __post_init__(self) -> None:
        if self.effective_to is not None and self.effective_from >= self.effective_to:
            raise ValueError("effective_from must be strictly earlier than effective_to")
        if self.recorded_from.tzinfo is None:
            raise ValueError("recorded_from must be timezone-aware")
        if self.recorded_to is not None:
            if self.recorded_to.tzinfo is None:
                raise ValueError("recorded_to must be timezone-aware")
            if self.recorded_from >= self.recorded_to:
                raise ValueError("recorded_from must be strictly earlier than recorded_to")


@dataclass(frozen=True)
class LegalUnitRecord:
    unit_urn: str
    version_id: str
    text: str
    validity: BitemporalValidity


def is_effective_at(
    validity: BitemporalValidity,
    *,
    valid_at: date,
    as_of: datetime | None = None,
) -> bool:
    if valid_at < validity.effective_from:
        return False
    if validity.effective_to is not None and valid_at >= validity.effective_to:
        return False

    tx_time = as_of or datetime.now(timezone.utc)
    if tx_time.tzinfo is None:
        raise ValueError("as_of must be timezone-aware")
    if tx_time < validity.recorded_from:
        return False
    if validity.recorded_to is not None and tx_time >= validity.recorded_to:
        return False
    return True


def _intervals_overlap(start_a, end_a, start_b, end_b) -> bool:
    if end_a is not None and end_a <= start_b:
        return False
    if end_b is not None and end_b <= start_a:
        return False
    return True


def detect_temporal_overlap(a: BitemporalValidity, b: BitemporalValidity) -> bool:
    valid_overlap = _intervals_overlap(
        a.effective_from,
        a.effective_to,
        b.effective_from,
        b.effective_to,
    )
    tx_overlap = _intervals_overlap(
        a.recorded_from,
        a.recorded_to,
        b.recorded_from,
        b.recorded_to,
    )
    return valid_overlap and tx_overlap


def select_effective_version(
    records: Sequence[LegalUnitRecord],
    *,
    unit_urn: str,
    valid_at: date,
    as_of: datetime | None = None,
) -> LegalUnitRecord | None:
    target_urn = parse_unit_urn(unit_urn).canonical_urn
    matches = [
        rec
        for rec in records
        if parse_unit_urn(rec.unit_urn).canonical_urn == target_urn
        and is_effective_at(rec.validity, valid_at=valid_at, as_of=as_of)
    ]
    if len(matches) > 1:
        raise ValueError(f"Overlapping active bi-temporal records for {target_urn} at {valid_at}")
    return matches[0] if matches else None
