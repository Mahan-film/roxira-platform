from __future__ import annotations

import json
import re
from datetime import date, datetime
from pathlib import Path

import pytest

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures/akn_eli_bitemporal_golden_v1.json"
_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_AKN_SLASH_RE = re.compile(
    r"^/akn/(?P<pack>[a-z0-9_-]+)/(?P<doc_type>[a-z0-9_-]+)/(?P<yod>\d{4}(?:-\d{2}-\d{2})?)/(?P<num>[a-z0-9_-]+)"
    r"(?:/(?P<lang>[a-z]{2,3})(?:@(?P<ver>\d{4}-\d{2}-\d{2}))?)?(?:/main)?(?:#(?P<frag>[a-z0-9_.-]+))?$"
)
_AKN_URN_RE = re.compile(
    r"^urn:lex:(?P<pack>[a-z0-9_-]+):(?P<doc_type>[a-z0-9_-]+):(?P<yod>\d{4}(?:-\d{2}-\d{2})?):(?P<num>[a-z0-9_-]+)"
    r"(?:@(?P<ver>\d{4}-\d{2}-\d{2}))?(?:!(?P<frag>[a-z0-9_.-]+))?$"
)
_ELI_RE = re.compile(
    r"^(?:https?://[^/]+)?/?eli/(?P<pack>[a-z0-9_-]+)/(?P<doc_type>[a-z0-9_-]+)/(?P<yod>\d{4}(?:/\d{2}/\d{2})?)/(?P<num>[a-z0-9_-]+)"
    r"(?P<tail>(?:/[a-z0-9_.-]+)*)$"
)


def _canonicalize_reference(raw: str) -> tuple[str, str]:
    if not raw or not raw.strip():
        raise ValueError("empty unit_urn")
    s = raw.translate(_DIGITS).strip().lower()
    if ".." in s or "\\" in s or any(ch.isspace() for ch in s):
        raise ValueError("unsafe unit_urn")
    if m := _AKN_SLASH_RE.match(s):
        ver = f"@{m.group('ver')}" if m.group("ver") else ""
        frag = f"!{m.group('frag')}" if m.group("frag") else ""
        return "akn", f"urn:lex:{m.group('pack')}:{m.group('doc_type')}:{m.group('yod')}:{m.group('num')}{ver}{frag}"
    if m := _AKN_URN_RE.match(s):
        ver = f"@{m.group('ver')}" if m.group("ver") else ""
        frag = f"!{m.group('frag')}" if m.group("frag") else ""
        return "akn", f"urn:lex:{m.group('pack')}:{m.group('doc_type')}:{m.group('yod')}:{m.group('num')}{ver}{frag}"
    if m := _ELI_RE.match(s):
        segs = [p for p in (m.group("tail") or "").split("/") if p and not re.fullmatch(r"[a-z]{2,3}", p)]
        frag = f"!{'__'.join(segs)}" if segs else ""
        return "eli", f"urn:lex:{m.group('pack')}:{m.group('doc_type')}:{m.group('yod').replace('/', '-')}:{m.group('num')}{frag}"
    raise ValueError("unrecognized unit_urn")


def _load_fixture() -> dict:
    data = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert data["schema_version"] == 1
    assert data["contract"] == "smartjudge.akn_eli_bitemporal.v1"
    return data


@pytest.mark.parametrize("vec", _load_fixture()["urn_vectors"], ids=lambda v: v["id"])
def test_akn_eli_golden_urn_byte_parity(vec: dict) -> None:
    scheme, canonical = _canonicalize_reference(vec["input"])
    assert scheme == vec["expected_scheme"]
    assert canonical.encode("utf-8") == vec["expected_canonical_urn"].encode("utf-8")


def test_akn_eli_golden_invalid_urns_and_bitemporal_intervals() -> None:
    data = _load_fixture()
    for bad in data["invalid_urns"]:
        with pytest.raises(ValueError):
            _canonicalize_reference(bad)

    for tv in data["bitemporal_vectors"]:
        eff_from = date.fromisoformat(tv["effective_from"])
        eff_to = date.fromisoformat(tv["effective_to"]) if tv["effective_to"] else None
        rec_from = datetime.fromisoformat(tv["recorded_from"])
        rec_to = datetime.fromisoformat(tv["recorded_to"]) if tv["recorded_to"] else None
        for q in tv["queries"]:
            vat = date.fromisoformat(q["valid_at"])
            as_of = datetime.fromisoformat(q["as_of"])
            active = (
                vat >= eff_from
                and (eff_to is None or vat < eff_to)
                and as_of >= rec_from
                and (rec_to is None or as_of < rec_to)
            )
            assert active is q["expected_effective"]
