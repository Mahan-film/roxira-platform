"""Parity audit tests for #1393: index/query Persian normalisation & golden vectors."""

from __future__ import annotations

import json
from pathlib import Path

import pytest


def _gate():
    from output_apps.generated_modules.smartjudge.ops import persian_norm_parity_gate

    return persian_norm_parity_gate


def _persian_norm():
    from output_apps.generated_modules.smartjudge import persian_norm

    return persian_norm


def test_golden_vectors_full_parity_and_idempotency():
    gate = _gate()
    vectors = gate.load_golden_vectors()
    assert len(vectors) == 10
    violations = gate.verify_golden_vector_parity()
    assert violations == []


def test_golden_loader_fails_closed_on_missing_and_invalid(tmp_path: Path):
    gate = _gate()
    with pytest.raises(FileNotFoundError):
        gate.load_golden_vectors(tmp_path / "missing.json")

    bad_schema = tmp_path / "bad_schema.json"
    bad_schema.write_text(
        json.dumps({"schema_version": 99, "contract": "persian_norm.normalize_persian_search", "vectors": []}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="schema_version"):
        gate.load_golden_vectors(bad_schema)

    bad_contract = tmp_path / "bad_contract.json"
    bad_contract.write_text(
        json.dumps({"schema_version": 1, "contract": "other", "vectors": []}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="contract"):
        gate.load_golden_vectors(bad_contract)


# 25 adversarial legal query/document pairs covering Arabic letters, digits
# (Persian, Arabic-Indic, Devanagari/Eastern), ZWNJ preservation/edges,
# invisible bidi/ZWSP spoofing chars, harakat/tatweel, and hamza variants.
ADVERSARIAL_LEGAL_PAIRS: list[tuple[str, str, str, bool]] = [
    ("arabic_yeh_kaf_civil", "قانون مدني و كتاب تجارت", "قانون مدنی و کتاب تجارت", False),
    ("alef_maksura_verdict", "رأى وحدت رويه", "رای وحدت رویه", False),
    ("yeh_hamza_responsibility", "مسئوليت مدنى كارفرما", "مسیولیت مدنی کارفرما", False),
    ("teh_marbuta_article_251", "مادة ۲۵۱ قانون آیین دادرسی", "ماده 251 قانون ایین دادرسی", False),
    ("heh_yeh_above_note", "تبصرۀ ۲ مادۀ ۵۲۲", "تبصره 2 ماده 522", False),
    ("heh_goal_and_doachashmee", "تبصرہ ۱ مادھ ۱۰", "تبصره 1 ماده 10", False),
    ("persian_vs_ascii_digits_251", "ماده ۲۵۱ قانون مالیات", "ماده 251 قانون مالیات", False),
    ("arabic_indic_vs_ascii_digits", "ماده ٢٥١ بند ١٥ جزء ٣", "ماده 251 بند 15 جزء 3", False),
    ("devanagari_eastern_vs_ascii_digits", "ماده २५१ تبصره २", "ماده 251 تبصره 2", False),
    ("mixed_three_digit_scripts", "ماده ۲٥१ بند ०٩۳", "ماده 251 بند 093", False),
    ("zwnj_collapsed_bylaw", "آیین\u200c\u200cنامه اجرایی", "آیین\u200cنامه اجرایی", False),
    ("zwnj_edge_stripped_claim", "\u200cدادخواست\u200c، مطالبه خسارت\u200c", "دادخواست، مطالبه خسارت", False),
    ("zwnj_edge_circular", " \u200c بخشنامه \u200c شماره ۱۲ ", "بخشنامه شماره 12", False),
    ("zwnj_ocr_split_bylaw", "آیین\u200cنامه اجرایی ماده ۲۵۱", "آیین نامه اجرایی ماده 251", True),
    ("zwnj_ocr_split_compound_verb", "پرداخت خسارت می\u200cشود", "پرداخت خسارت می شود", True),
    ("zwnj_ocr_split_appeal", "تجدید\u200cنظرخواهی مدنی", "تجدید نظرخواهی مدنی", True),
    ("zwsp_u200b_spoofing_in_word", "ماد\u200bه ۲۵۱ دادخوا\u200bست", "ماده 251 دادخواست", False),
    ("zwsp_and_rtl_marks", "\u200f\u200bبخشنامه\u200e \u202bشماره\u202c ۱۴۰", "بخشنامه شماره 140", False),
    ("bidi_override_and_bom", "\ufeff\u202aقانون\u202d \u202eکار\u202c ماده ۱۰", "قانون کار ماده 10", False),
    ("bidi_isolate_and_alm_soft_hyphen", "\u2066حق\u00adالتحریر\u2069\u061c رسمی", "حقالتحریر رسمی", False),
    ("zwj_u200d_spoof", "بخش\u200dنامه داد\u200dخواست", "بخشنامه دادخواست", False),
    ("harakat_tanwin_shadda", "قانونِ مَدَنیّ مصوّبِ مجلس", "قانون مدنی مصوب مجلس", False),
    ("tatweel_kashida_stretch", "دادخــــــواستِ ابطــــالِ بخشــــنامه", "دادخواست ابطال بخشنامه", False),
    ("phone_spelling_tamin_hamza", "تأمین خواسته در دادگاه", "تامین خواسته در دادگاه", False),
    ("decomposed_hamza_u0654_tamin", "تا\u0654مین اجتماعی و رئیس شعبه", "تامین اجتماعی و رییس شعبه", False),
]


@pytest.mark.parametrize(
    ("pair_id", "indexed_text", "query_text", "zwnj_space_fold_only"),
    ADVERSARIAL_LEGAL_PAIRS,
    ids=[row[0] for row in ADVERSARIAL_LEGAL_PAIRS],
)
def test_adversarial_legal_index_query_parity(
    pair_id: str,
    indexed_text: str,
    query_text: str,
    zwnj_space_fold_only: bool,
):
    gate = _gate()
    violations = gate.check_index_query_symmetry(
        indexed_text,
        query_text,
        pair_id=pair_id,
        include_tokenize_paths=True,
        allow_zwnj_space_fold_only=zwnj_space_fold_only,
    )
    assert violations == [], f"{pair_id}: {violations}"


def test_zwnj_preserved_in_canonical_legal_compounds():
    pn = _persian_norm()
    assert pn.normalize_persian_search("آیین‌نامه اجرایی") == "ایین\u200cنامه اجرایی"
    assert pn.normalize_persian_search("دادخواست‌نویس") == "دادخواست\u200cنویس"
    assert pn.normalize_persian_search("بخشنامه‌ها") == "بخشنامه\u200cها"


def test_audit_corpus_record_detects_all_unnormalized_classes():
    gate = _gate()
    dirty = {
        "id": "chunk-bad-1",
        "text_display": "ماده ۲۵۱ آیین‌نامه",
        "text_search_norm": "\u200b\u200fمادة\u0640 ۲۵۱ \u200cآيين‌\u200cنامة",
        "article_no": "۲۵۱",
        "law_name": "قانون مدني",
        "law_name_norm": "قانون مدني",
    }
    violations = gate.audit_corpus_record(dirty, record_index=1)
    codes = {v.code for v in violations}
    assert "INVISIBLE_SPOOF_CHAR" in codes
    assert "ARABIC_VARIANT_CHAR" in codes
    assert "NON_ASCII_DIGIT" in codes
    assert "HARAKAT_OR_TATWEEL" in codes
    assert "EDGE_OR_MULTI_ZWNJ" in codes
    assert "SOURCE_NORM_DRIFT" in codes
    assert "ARTICLE_NUMBER_NOT_NORMALIZED" in codes


def test_audit_corpus_record_clean_and_qdrant_payload_wrapper():
    gate = _gate()
    pn = _persian_norm()
    raw = "ماده ۲۵۱ آیین‌نامه اجرایی"
    fields = pn.build_chunk_text_fields(raw)
    clean_record = {
        "id": "pt-1",
        "payload": {
            **fields,
            "article_no": "251",
            "law_name": "قانون مالیات",
            "law_name_norm": pn.normalize_persian_search("قانون مالیات"),
        },
    }
    assert gate.audit_corpus_record(clean_record, record_index=1) == []


def test_audit_corpus_record_flags_missing_norm_and_non_object():
    gate = _gate()
    missing = gate.audit_corpus_record({"id": "legacy-1", "text": "ماده ۱۰"}, record_index=1)
    assert {v.code for v in missing} == {"MISSING_TEXT_SEARCH_NORM"}
    assert gate.audit_corpus_record(
        {"id": "legacy-1", "text": "ماده ۱۰"},
        record_index=1,
        require_text_search_norm=False,
    ) == []
    bad_type = gate.audit_corpus_record(["not", "a", "dict"], record_index=2)
    assert {v.code for v in bad_type} == {"NON_OBJECT_RECORD"}


def test_audit_jsonl_corpus_read_only_and_fail_closed(tmp_path: Path):
    gate = _gate()
    pn = _persian_norm()
    good_raw = "ماده ۲۵۱ آیین‌نامه"
    good_row = {"id": "ok-1", **pn.build_chunk_text_fields(good_raw), "article_no": "251"}
    bad_row = {"id": "bad-1", "text_display": "ماده ۱۰", "text_search_norm": "مادة ۱۰"}

    jsonl = tmp_path / "staged_chunks.jsonl"
    content = (
        json.dumps(good_row, ensure_ascii=False)
        + "\n"
        + "\n"
        + json.dumps(bad_row, ensure_ascii=False)
        + "\n"
        + "{not-json\n"
    )
    jsonl.write_text(content, encoding="utf-8")

    report = gate.audit_jsonl_corpus(jsonl)
    assert report.passed is False
    assert report.total_records == 3
    assert report.checked_records == 2
    assert report.invalid_json_lines == 1
    assert any(v.record_id == "bad-1" for v in report.violations)
    assert any(v.code == "INVALID_JSON" for v in report.violations)
    # Strictly read-only: input file untouched.
    assert jsonl.read_text(encoding="utf-8") == content

    # Respect max_records
    truncated = gate.audit_jsonl_corpus(jsonl, max_records=1)
    assert truncated.passed is True
    assert truncated.total_records == 1

    # Fail closed on missing file or bad max_records
    with pytest.raises(FileNotFoundError):
        gate.audit_jsonl_corpus(tmp_path / "absent.jsonl")
    with pytest.raises(ValueError, match="max_records"):
        gate.audit_jsonl_corpus(jsonl, max_records=0)


def test_scan_normalizer_bypass_sites_detects_real_repo_status():
    gate = _gate()
    repo_root = Path(__file__).resolve().parents[4]
    findings = gate.scan_normalizer_bypass_sites(repo_root)
    by_path = {f.path: f for f in findings}

    assert by_path["output_apps/generated_modules/smartjudge/persian_norm.py"].uses_shared_persian_norm is True
    assert by_path["output_apps/generated_modules/smartjudge/legal_tokenize.py"].uses_shared_persian_norm is True
    assert (
        by_path["output_apps/generated_modules/smartjudge/legal_graph/law_ingester_pipeline.py"].uses_shared_persian_norm
        is True
    )
    assert by_path["scripts/smartjudge/backfill_text_norm.py"].uses_shared_persian_norm is True

    # Documented legacy ingest/query bypasses must be flagged truthfully.
    for bypass_rel in (
        "scripts/legal/ingest_pipeline.py",
        "scripts/w6_ingest_dotic.py",
        "scripts/legal_data_ingestor.py",
        "output_apps/generated_modules/smartjudge/legal_graph/retrieval_boost.py",
    ):
        finding = by_path[bypass_rel]
        assert finding.exists is True
        assert finding.uses_shared_persian_norm is False
        assert finding.has_local_normalizer is True


def test_cli_exit_codes_and_report_json(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    gate = _gate()
    pn = _persian_norm()
    clean_jsonl = tmp_path / "clean.jsonl"
    clean_jsonl.write_text(
        json.dumps({"id": "c1", **pn.build_chunk_text_fields("ماده ۲۵۱")}, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    report_path = tmp_path / "report.json"

    rc = gate.main(["--check-golden", "--jsonl", str(clean_jsonl), "--report-json", str(report_path)])
    assert rc == 0
    saved = json.loads(report_path.read_text(encoding="utf-8"))
    assert saved["golden"]["passed"] is True
    assert saved["jsonl"]["passed"] is True

    dirty_jsonl = tmp_path / "dirty.jsonl"
    dirty_jsonl.write_text(
        json.dumps({"id": "d1", "text": "مادة ٢٥١", "text_search_norm": "مادة ٢٥١"}, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    assert gate.main(["--jsonl", str(dirty_jsonl)]) == 1
    assert gate.main(["--jsonl", str(tmp_path / "missing.jsonl")]) == 2
    captured = capsys.readouterr()
    assert "not found" in captured.err.lower()
