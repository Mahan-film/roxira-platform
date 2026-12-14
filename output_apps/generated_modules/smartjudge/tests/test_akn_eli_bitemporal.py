from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from output_apps.generated_modules.smartjudge.legal_graph.akn_eli_bitemporal import (
    BitemporalValidity,
    LegalUnitRecord,
    detect_temporal_overlap,
    is_effective_at,
    parse_unit_urn,
    select_effective_version,
)


def test_parse_akn_slash_urn_and_eli_resolve_to_same_canonical_urn():
    akn_slash = parse_unit_urn("/akn/default-pack/act/1399-03-04/1234/fa@2024-01-01/main#art_5__para_2__point_a")
    akn_urn = parse_unit_urn("urn:lex:default-pack:act:1399-03-04:1234@2024-01-01!art_5__para_2__point_a")
    eli_uri = parse_unit_urn("eli/default-pack/act/1399/03/04/1234/art_5/para_2/point_a/fa")

    assert akn_slash.scheme == "akn"
    assert akn_urn.scheme == "akn"
    assert eli_uri.scheme == "eli"
    assert akn_slash.canonical_urn == akn_urn.canonical_urn
    assert akn_slash.article == "5"
    assert akn_slash.paragraph == "2"
    assert akn_slash.point == "a"
    assert eli_uri.canonical_urn == "urn:lex:default-pack:act:1399-03-04:1234!art_5__para_2__point_a"


def test_parse_unit_urn_normalises_persian_digits_and_rejects_unsafe_inputs():
    parsed = parse_unit_urn("urn:lex:default-pack:act:۱۴۰۳:۴۵!art_۱۲")
    assert parsed.year_or_date == "1403"
    assert parsed.doc_number == "45"
    assert parsed.article == "12"

    for bad in ("", "   ", "../etc/passwd", "urn:lex:default-pack:act:2024:1!art_1\nbad", "http://not-eli/foo"):
        with pytest.raises(ValueError):
            parse_unit_urn(bad)


def test_bitemporal_validity_half_open_and_version_selection():
    tx_t0 = datetime(2025, 1, 1, tzinfo=timezone.utc)
    tx_t1 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    v1 = LegalUnitRecord(
        unit_urn="urn:lex:default-pack:act:2020:10!art_1",
        version_id="v1",
        text="original rule",
        validity=BitemporalValidity(
            effective_from=date(2020, 1, 1),
            effective_to=date(2026, 1, 1),
            recorded_from=tx_t0,
            recorded_to=None,
        ),
    )
    v2 = LegalUnitRecord(
        unit_urn="/akn/default-pack/act/2020/10/fa/main#art_1",
        version_id="v2",
        text="amended rule",
        validity=BitemporalValidity(
            effective_from=date(2026, 1, 1),
            effective_to=None,
            recorded_from=tx_t1,
            recorded_to=None,
        ),
    )

    assert not detect_temporal_overlap(v1.validity, v2.validity)
    assert is_effective_at(v1.validity, valid_at=date(2025, 6, 1), as_of=tx_t0)
    assert not is_effective_at(v1.validity, valid_at=date(2026, 1, 1), as_of=tx_t1)

    picked_2025 = select_effective_version(
        [v1, v2],
        unit_urn="eli/default-pack/act/2020/10/art_1",
        valid_at=date(2025, 6, 1),
        as_of=tx_t1,
    )
    assert picked_2025 is not None and picked_2025.version_id == "v1"

    picked_2026 = select_effective_version(
        [v1, v2],
        unit_urn="urn:lex:default-pack:act:2020:10!art_1",
        valid_at=date(2026, 2, 1),
        as_of=tx_t1,
    )
    assert picked_2026 is not None and picked_2026.version_id == "v2"


def test_bitemporal_rejects_inverted_intervals_and_overlapping_active_records():
    tx_t0 = datetime(2025, 1, 1, tzinfo=timezone.utc)
    with pytest.raises(ValueError, match="effective_from"):
        BitemporalValidity(
            effective_from=date(2026, 1, 1),
            effective_to=date(2026, 1, 1),
            recorded_from=tx_t0,
        )
    with pytest.raises(ValueError, match="timezone-aware"):
        BitemporalValidity(
            effective_from=date(2025, 1, 1),
            effective_to=None,
            recorded_from=datetime(2025, 1, 1),
        )

    dup_a = LegalUnitRecord(
        unit_urn="urn:lex:default-pack:act:2020:10!art_1",
        version_id="a",
        text="a",
        validity=BitemporalValidity(effective_from=date(2020, 1, 1), effective_to=None, recorded_from=tx_t0),
    )
    dup_b = LegalUnitRecord(
        unit_urn="urn:lex:default-pack:act:2020:10!art_1",
        version_id="b",
        text="b",
        validity=BitemporalValidity(effective_from=date(2024, 1, 1), effective_to=None, recorded_from=tx_t0),
    )
    assert detect_temporal_overlap(dup_a.validity, dup_b.validity)
    with pytest.raises(ValueError, match="Overlapping active"):
        select_effective_version(
            [dup_a, dup_b],
            unit_urn="urn:lex:default-pack:act:2020:10!art_1",
            valid_at=date(2025, 1, 1),
            as_of=tx_t0,
        )
