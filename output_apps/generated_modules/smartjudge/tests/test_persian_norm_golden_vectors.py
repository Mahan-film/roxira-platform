from __future__ import annotations

import json
from pathlib import Path

import pytest

from output_apps.generated_modules.smartjudge.persian_norm import (
    build_chunk_text_fields,
    normalize_persian_search,
)

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures/persian_norm_golden_v1.json"


def _load_vectors() -> list[dict]:
    data = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert data["schema_version"] == 1
    assert data["contract"] == "persian_norm.normalize_persian_search"
    return data["vectors"]


@pytest.mark.parametrize("vec", _load_vectors(), ids=lambda v: v["id"])
def test_persian_norm_golden_byte_parity(vec: dict) -> None:
    actual = normalize_persian_search(vec["input"])
    expected = vec["expected_norm"]
    assert actual.encode("utf-8") == expected.encode("utf-8")

    if "expected_utf8_hex" in vec:
        assert actual.encode("utf-8").hex() == vec["expected_utf8_hex"]

    # Idempotency + index/query symmetry
    assert normalize_persian_search(actual).encode("utf-8") == expected.encode("utf-8")
    fields = build_chunk_text_fields(vec["input"])
    assert fields["text_display"] == ("" if vec["input"] is None else str(vec["input"]))
    assert fields["text_search_norm"].encode("utf-8") == expected.encode("utf-8")
