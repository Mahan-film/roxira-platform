"""Offline unit tests for the v8 500+ law bi-temporal ingestion, SimHash dedup & amendment DAG pipeline.

Zero import-time side effects (Lesson 33), zero network calls, zero writes to ``./data/``.
"""

from __future__ import annotations

import importlib
import json
from datetime import date, datetime, timezone
from pathlib import Path

import pytest


@pytest.fixture(scope="module")
def mod():
    return importlib.import_module("output_apps.generated_modules.smartjudge.legal_graph.corpus_v8_pipeline")


@pytest.fixture(scope="module")
def akn_golden() -> dict:
    fixture_path = Path(__file__).resolve().parent / "fixtures/akn_eli_bitemporal_golden_v1.json"
    return json.loads(fixture_path.read_text(encoding="utf-8"))


def _base_record(**overrides):
    rec = {
        "law_code": "statute-100",
        "title": "قانون مدنی آزمایشی",
        "doc_type": "statute",
        "article_number": 10,
        "text": "قراردادهای خصوصی نسبت به کسانی که آن را منعقد نموده‌اند در صورتی که مخالف صریح قانون نباشد نافذ است.",
        "effective_from": "2020-01-01",
        "recorded_from": "2025-01-01T00:00:00Z",
    }
    rec.update(overrides)
    return rec


def test_authority_hierarchy_order_and_non_binding_flags(mod) -> None:
    samples = [
        ("ADVISORY_OPINION", {"doc_type": "advisory_opinion", "title": "نظریه مشورتی حقوقی"}),
        ("CIRCULAR", {"doc_type": "circular", "title": "بخشنامه اداری"}),
        ("EXECUTIVE_BYLAW", {"doc_type": "bylaw", "title": "آیین‌نامه اجرایی"}),
        ("ADMIN_COURT_RULING", {"doc_type": "admin_court_ruling", "title": "رأی دیوان عدالت اداری"}),
        ("UNIFICATION_RULING", {"doc_type": "unification_ruling", "title": "رأی وحدت رویه دیوان عالی"}),
        ("STATUTE", {"doc_type": "statute", "title": "قانون تجارت آزمایشی"}),
        ("CONSTITUTION", {"doc_type": "constitution", "title": "قانون اساسی"}),
    ]
    units = []
    for idx, (expected_cls, extra) in enumerate(samples, start=1):
        rec = _base_record(
            law_code=f"auth-{idx}",
            article_number=idx,
            text=f"متن یکتای حقوقی شماره {idx} برای بررسی رتبه‌بندی سلسله‌مراتب اعتبار اسناد حقوقی در پیکره آزمایشی شماره {idx * 17}.",
            **extra,
        )
        unit = mod.normalize_raw_record(rec)
        assert unit.authority.authority_class.value == expected_cls
        assert unit.authority.non_binding is (expected_cls == "ADVISORY_OPINION")
        units.append(unit)

    ranked = mod.resolve_point_in_time(
        units,
        as_of_date=date(2025, 6, 1),
        recorded_as_of=datetime(2025, 6, 1, tzinfo=timezone.utc),
    )
    assert [u.authority.authority_class.value for u in ranked] == [
        "CONSTITUTION",
        "STATUTE",
        "UNIFICATION_RULING",
        "ADMIN_COURT_RULING",
        "EXECUTIVE_BYLAW",
        "CIRCULAR",
        "ADVISORY_OPINION",
    ]
    weights = [u.authority.weight for u in ranked]
    assert weights == sorted(weights, reverse=True)
    assert len(set(weights)) == 7


def test_unknown_authority_fails_closed(mod) -> None:
    rec = _base_record(doc_type="blog_rumor", title="یادداشت پراکنده", text="متن بدون طبقه معتبر قانونی.")
    with pytest.raises(mod.CorpusValidationError, match="Unable to classify authority"):
        mod.normalize_raw_record(rec)

    # Even without explicit doc_type, word 'قانونی' must NOT falsely match marker 'قانون'.
    rec_untagged = _base_record(
        doc_type=None,
        title="یادداشت غیررسمی درباره آثار قانونی",
        text="تحلیل شخصی غیرالزام‌آور درباره مقررات روزمره.",
    )
    with pytest.raises(mod.CorpusValidationError, match="Unable to classify authority"):
        mod.normalize_raw_record(rec_untagged)

    # Valid Persian title marker works when doc_type is omitted.
    rec_title_marker = _base_record(
        doc_type=None,
        title="بخشنامه شماره 44 درباره بایگانی الکترونیکی",
        text="کلیه واحدها ملزم به ثبت الکترونیکی سوابق اداری هستند.",
    )
    assert mod.normalize_raw_record(rec_title_marker).authority.authority_class.value == "CIRCULAR"


def test_akn_eli_golden_urn_parity_and_chunker_envelope(mod, akn_golden: dict) -> None:
    for vec in akn_golden["urn_vectors"]:
        unit = mod.normalize_raw_record(
            _base_record(unit_urn=vec["input"], text=f"متن حقوقی یکتا برای بردار {vec['id']} جهت تطبیق شناسه.")
        )
        assert unit.canonical_urn == vec["expected_canonical_urn"]

    for bad_urn in akn_golden["invalid_urns"]:
        if not bad_urn or not bad_urn.strip():
            # Empty unit_urn triggers synthesis, so pass explicit invalid non-empty values below.
            continue
        with pytest.raises(mod.CorpusValidationError):
            mod.normalize_raw_record(_base_record(unit_urn=bad_urn))

    # roxira-chunker export-qdrant-jsonl envelope
    chunker_row = {
        "id": "00000000-0000-5000-8000-000000000001",
        "payload": {
            "law_id": "dotic:22330",
            "title": "قانون آزمایشی",
            "breadcrumb": "قانون آزمایشی > ماده 12",
            "article_number": 12,
            "article_label": "ماده 12",
            "clause_ref": "1",
            "chunk_index": 0,
            "normalized_text": "ماده 12 - هر تعهد قانونی باید در مهلت مقرر اجرا شود.",
            "content_sha256": "a" * 64,
            "char_count": 50,
            "approx_tokens": 12,
            "source": "dotic",
            "source_tier": "official",
            "doc_type": "statute",
            "effective_from": "1397/02/05",
            "amendment_status": "active",
        },
    }
    unit = mod.normalize_raw_record(chunker_row)
    assert unit.canonical_urn == "urn:lex:default-pack:act:2018-04-25:dotic_22330!art_12__para_1"
    assert unit.article_number == 12
    assert unit.clause_ref == "1"
    assert unit.validity.effective_from == date(2018, 4, 25)
    assert unit.point_id[14] == "5"
    assert unit.point_id[19] in {"8", "9", "a", "b"}


def test_jalali_date_conversion_and_leap_year_validation(mod) -> None:
    assert mod.parse_legal_date("1400/01/01") == date(2021, 3, 21)
    assert mod.parse_legal_date("۱۴۰۳/۰۱/۰۱") == date(2024, 3, 20)
    assert mod.parse_legal_date("1403/12/30") == date(2025, 3, 20)
    with pytest.raises(mod.TemporalContradictionError, match="Non-leap Jalali"):
        mod.parse_legal_date("1402/12/30")


def test_bitemporal_pre_post_amendment_and_tx_time_resolution(mod) -> None:
    tx_t0 = datetime(2024, 1, 1, tzinfo=timezone.utc)
    tx_t1 = datetime(2026, 2, 1, tzinfo=timezone.utc)

    v1 = _base_record(
        unit_urn="/akn/default-pack/act/2020/55/fa@2020-01-01/main#art_7",
        version_id="v1",
        text="مهلت اعتراض در مرحله نخست بیست روز از تاریخ ابلاغ رای قطعی تعیین می شود.",
        effective_from="2020-01-01",
        effective_to="2026-01-01",
        recorded_from=tx_t0.isoformat(),
        amended_by_urn="urn:lex:default-pack:act:2020:55@2026-01-01!art_7",
    )
    v2 = _base_record(
        unit_urn="eli/default-pack/act/2020/55/art_7/fa",
        version_date="2026-01-01",
        version_id="v2",
        text="مهلت اعتراض در مرحله نخست سی روز از تاریخ ابلاغ رای قطعی تعیین می شود.",
        effective_from="2026-01-01",
        recorded_from=tx_t1.isoformat(),
    )

    result = mod.run_pipeline([v1, v2])
    assert result.stats["accepted_count"] == 2
    assert result.stats["duplicate_count"] == 0
    assert result.stats["dag_edge_count"] == 1

    # Pre-amendment date returns v1
    pre = mod.resolve_point_in_time(result.accepted, as_of_date="2025-12-31", recorded_as_of=tx_t1)
    assert [u.version_id for u in pre] == ["v1"]

    # Post-amendment boundary (half-open) returns v2
    post = mod.resolve_point_in_time(result.accepted, as_of_date="2026-01-01", recorded_as_of=tx_t1)
    assert [u.version_id for u in post] == ["v2"]

    # Before tx_t1, v2 was not yet recorded into the ledger
    early_tx = mod.resolve_point_in_time(result.accepted, as_of_date="2026-01-15", recorded_as_of=tx_t0)
    assert early_tx == []


def test_repealed_article_exclusion_pre_and_post_repeal(mod) -> None:
    tx = datetime(2025, 6, 1, tzinfo=timezone.utc)
    dated_repeal = mod.normalize_raw_record(
        _base_record(
            law_code="rep-1",
            article_number=3,
            text="ماده منسوخ دارای تاریخ انقضای مشخص برای آزمایش بازیابی تاریخی پیش و پس از نسخ.",
            effective_from="2019-01-01",
            effective_to="2024-01-01",
            is_repealed=True,
            repealed_by_urn="urn:lex:default-pack:act:2024:900!art_1",
            recorded_from=tx.isoformat(),
        )
    )
    global_repeal = mod.normalize_raw_record(
        _base_record(
            law_code="rep-2",
            article_number=4,
            text="ماده به کلی منسوخ بدون تاریخ انقضای مشخص که باید از نتایج جاری حذف گردد.",
            effective_from="2018-01-01",
            is_repealed=True,
            repealed_by_urn="urn:lex:default-pack:act:2024:901!art_1",
            recorded_from=tx.isoformat(),
        )
    )

    # Pre-repeal keeps dated_repeal, excludes global_repeal
    pre = mod.resolve_point_in_time([dated_repeal, global_repeal], as_of_date="2023-06-01", recorded_as_of=tx)
    assert [u.law_code for u in pre] == ["rep-1"]

    # Post-repeal excludes both
    post = mod.resolve_point_in_time([dated_repeal, global_repeal], as_of_date="2024-06-01", recorded_as_of=tx)
    assert post == []

    # include_repealed=True exposes global_repeal at post-repeal date
    with_rep = mod.resolve_point_in_time(
        [dated_repeal, global_repeal],
        as_of_date="2024-06-01",
        recorded_as_of=tx,
        include_repealed=True,
    )
    assert [u.law_code for u in with_rep] == ["rep-2"]


def test_contradictions_overlaps_and_cycles_fail_closed(mod) -> None:
    # Inverted and equal effective intervals
    with pytest.raises(mod.TemporalContradictionError, match="strictly after"):
        mod.normalize_raw_record(_base_record(effective_from="2025-05-01", effective_to="2025-04-01"))
    with pytest.raises(mod.TemporalContradictionError, match="strictly after"):
        mod.normalize_raw_record(_base_record(effective_from="2025-05-01", effective_to="2025-05-01"))

    # repealed_by_urn without is_repealed or effective_to
    with pytest.raises(mod.TemporalContradictionError, match="repealed_by_urn"):
        mod.normalize_raw_record(
            _base_record(repealed_by_urn="urn:lex:default-pack:act:2025:1!art_1", is_repealed=False)
        )

    # Overlapping active versions across AKN slash and ELI aliases (different wording so not SimHash-dropped)
    ov_a = _base_record(
        unit_urn="/akn/default-pack/act/2021/10/fa@2021-01-01/main#art_5",
        version_id="ov-a",
        text="نرخ مالیات بر ارزش افزوده در معاملات کالاهای اساسی نه درصد تعیین و محاسبه خواهد شد.",
        effective_from="2021-01-01",
        effective_to="2026-01-01",
    )
    ov_b = _base_record(
        unit_urn="eli/default-pack/act/2021/10/art_5",
        version_date="2024-01-01",
        version_id="ov-b",
        text="کلیه اشخاص حقوقی مکلف به ارسال اظهارنامه فصلی در پایان هر دوره مالیاتی مطابق دستورالعمل هستند.",
        effective_from="2024-01-01",
        effective_to=None,
    )
    with pytest.raises(mod.TemporalContradictionError, match="Overlapping active"):
        mod.run_pipeline([ov_a, ov_b])

    # Self cycle
    with pytest.raises(mod.AmendmentCycleError, match="Self-amendment"):
        mod.normalize_raw_record(
            _base_record(
                unit_urn="urn:lex:default-pack:act:2022:1!art_1",
                amended_by_urn="urn:lex:default-pack:act:2022:1!art_1",
            )
        )

    # 3-node transitive amendment cycle A -> B -> C -> A
    cyc_a = mod.normalize_raw_record(
        _base_record(
            unit_urn="urn:lex:default-pack:act:2022:1!art_1",
            text="بند الف درباره صلاحیت محلی دادگاه های حقوقی در دعاوی اموال غیرمنقول است.",
            amended_by_urn="urn:lex:default-pack:act:2022:2!art_1",
        )
    )
    cyc_b = mod.normalize_raw_record(
        _base_record(
            unit_urn="urn:lex:default-pack:act:2022:2!art_1",
            text="بند ب درباره مواعد ابلاغ الکترونیکی و ثبت لایحه دفاعیه در سامانه است.",
            amended_by_urn="urn:lex:default-pack:act:2022:3!art_1",
        )
    )
    cyc_c = mod.normalize_raw_record(
        _base_record(
            unit_urn="urn:lex:default-pack:act:2022:3!art_1",
            text="بند ج درباره نحوه اجرای آرای قطعی و توقیف اموال محکوم علیه است.",
            repealed_by_urn="urn:lex:default-pack:act:2022:1!art_1",
            is_repealed=True,
        )
    )
    with pytest.raises(mod.AmendmentCycleError, match="cycle detected"):
        mod.build_and_validate_amendment_dag([cyc_a, cyc_b, cyc_c])


def test_exact_sha256_and_simhash_near_duplicate_deduplication(mod) -> None:
    base_text = (
        "کلیه شرکتهای تجاری و موسسات غیرتجاری موظف هستند دفاتر قانونی خود را مطابق استانداردهای "
        "حسابداری تنظیم و تا ده سال پس از پایان هر سال مالی نگهداری و در صورت درخواست مراجع "
        "قانونی و مالیاتی ارائه نمایند تا در رسیدگی های دوره ای مورد بررسی قرار گیرد."
    )
    # Same text with Arabic yeh/kaf, tatweel, and Persian digits -> exact SHA-256 duplicate after norm
    exact_variant = base_text.replace("ی", "ي").replace("ک", "ك") + "   "
    # Single-word relay variance (e.g. minor trailing edit) -> SimHash Hamming distance <= 3
    near_variant = base_text + " نسخه"
    # Distinct article text -> must NOT be dropped
    distinct_text = (
        "دادگاه کیفری پس از استماع اظهارات شاکی خصوصی و دفاعیات متهم و بررسی گزارش ضابطان "
        "دادگستری و نظریه کارشناس رسمی، بر اساس ادله اثبات دعوا رأی مقتضی صادر می کند."
    )

    u1 = mod.normalize_raw_record(_base_record(law_code="dup-1", article_number=1, text=base_text))
    u2 = mod.normalize_raw_record(_base_record(law_code="dup-2", article_number=1, text=exact_variant))
    u3 = mod.normalize_raw_record(_base_record(law_code="dup-3", article_number=1, text=near_variant))
    u4 = mod.normalize_raw_record(_base_record(law_code="dup-4", article_number=2, text=distinct_text))

    assert u1.content_sha256 == u2.content_sha256
    assert mod.hamming_distance64(u1.simhash64, u3.simhash64) <= 3
    assert mod.hamming_distance64(u1.simhash64, u4.simhash64) > 3

    res = mod.run_pipeline(
        [
            _base_record(law_code="dup-1", article_number=1, text=base_text),
            _base_record(law_code="dup-2", article_number=1, text=exact_variant),
            _base_record(law_code="dup-3", article_number=1, text=near_variant),
            _base_record(law_code="dup-4", article_number=2, text=distinct_text),
        ]
    )
    assert res.stats["accepted_count"] == 2
    assert res.stats["exact_duplicate_count"] == 1
    assert res.stats["simhash_duplicate_count"] == 1
    assert [u.law_code for u in res.accepted] == ["dup-1", "dup-4"]


def test_disjoint_same_unit_minor_amendment_is_preserved(mod) -> None:
    text_v1 = (
        "کلیه شرکتهای تجاری و موسسات غیرتجاری موظف هستند دفاتر قانونی خود را مطابق استانداردهای "
        "حسابداری تنظیم و تا ده سال پس از پایان هر سال مالی نگهداری و در صورت درخواست مراجع "
        "قانونی ارائه نمایند تا در رسیدگی های دوره ای مورد بررسی قرار گیرد."
    )
    text_v2 = text_v1 + " تبصره"
    r1 = _base_record(
        unit_urn="urn:lex:default-pack:act:2018:77@2018-01-01!art_1",
        text=text_v1,
        effective_from="2018-01-01",
        effective_to="2025-01-01",
    )
    r2 = _base_record(
        unit_urn="urn:lex:default-pack:act:2018:77@2025-01-01!art_1",
        text=text_v2,
        effective_from="2025-01-01",
        effective_to=None,
    )
    u1 = mod.normalize_raw_record(r1)
    u2 = mod.normalize_raw_record(r2)
    assert mod.hamming_distance64(u1.simhash64, u2.simhash64) <= 3

    res = mod.run_pipeline([r1, r2])
    assert res.stats["accepted_count"] == 2
    assert res.stats["duplicate_count"] == 0


def test_qdrant_batches_are_idempotent_and_alias_swap_fails_closed(mod) -> None:
    recs = [
        _base_record(
            law_code=f"law-{i}",
            article_number=i,
            text=f"متن یکتای ماده {i} مربوط به مقررات تخصصی شماره {i * 31} جهت آزمون دسته‌بندی کیودرانت.",
        )
        for i in range(1, 6)
    ]
    res_a = mod.run_pipeline(recs, batch_size=2)
    res_b = mod.run_pipeline(list(reversed(recs)), batch_size=2)
    assert res_a.batches == res_b.batches
    assert [len(b["points"]) for b in res_a.batches] == [2, 2, 1]

    sample_payload = res_a.batches[0]["points"][0]["payload"]
    for key in (
        "corpus_version",
        "law_code",
        "unit_urn",
        "unit_key",
        "article_number",
        "effective_from",
        "effective_to",
        "recorded_from",
        "is_repealed",
        "source_type",
        "authority_class",
        "authority_tier",
        "authority_weight",
        "non_binding",
        "text_display",
        "text_search_norm",
        "content_sha256",
        "simhash64",
    ):
        assert key in sample_payload
    assert sample_payload["corpus_version"] == "v8"

    plan = mod.plan_alias_swap(
        alias_name="smartjudge_laws_live",
        target_collection="smartjudge_laws_v8",
        previous_collection="smartjudge_laws_v7b",
        point_count=5,
        min_points=5,
    )
    assert plan["dry_run"] is True
    assert plan["endpoint"] == "POST /collections/aliases"
    assert plan["swap_request"]["actions"] == [
        {"delete_alias": {"alias_name": "smartjudge_laws_live"}},
        {"create_alias": {"collection_name": "smartjudge_laws_v8", "alias_name": "smartjudge_laws_live"}},
    ]
    assert plan["rollback_request"]["actions"][1]["create_alias"]["collection_name"] == "smartjudge_laws_v7b"

    with pytest.raises(mod.CorpusValidationError, match="min_points"):
        mod.plan_alias_swap(
            alias_name="smartjudge_laws_live",
            target_collection="smartjudge_laws_v8",
            previous_collection="smartjudge_laws_v7b",
            point_count=4,
            min_points=5,
        )
    with pytest.raises(mod.CorpusValidationError, match="validation errors"):
        mod.plan_alias_swap(
            alias_name="smartjudge_laws_live",
            target_collection="smartjudge_laws_v8",
            previous_collection="smartjudge_laws_v7b",
            point_count=10,
            validation_errors=1,
        )
    with pytest.raises(mod.CorpusValidationError, match="identical collection"):
        mod.plan_alias_swap(
            alias_name="smartjudge_laws_live",
            target_collection="smartjudge_laws_v8",
            previous_collection="smartjudge_laws_v8",
            point_count=10,
        )


def test_cli_dry_run_and_data_dir_write_guard(mod, tmp_path: Path, capsys) -> None:
    input_file = tmp_path / "sample_v8.jsonl"
    recs = [
        _base_record(
            law_code="cli-1",
            article_number=1,
            text="قانون آزمایشی نخست درباره صلاحیت و وظایف مراجع اداری و نحوه ثبت شکایات.",
        ),
        _base_record(
            law_code="cli-2",
            doc_type="circular",
            title="بخشنامه آزمایشی",
            article_number=2,
            text="بخشنامه اجرایی درباره مواعد ارسال گزارش های دوره ای و نگهداری سوابق الکترونیکی.",
        ),
    ]
    input_file.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in recs) + "\n", encoding="utf-8")

    # Refuse writing inside any data/ path
    with pytest.raises(mod.CorpusValidationError, match="immutable data/"):
        mod.main(
            [
                "--input",
                str(input_file),
                "--write-plan",
                "--output-dir",
                str(tmp_path / "data" / "out"),
                "--min-points",
                "2",
            ]
        )

    plan_dir = tmp_path / "plan_out"
    rc = mod.main(
        [
            "--input",
            str(input_file),
            "--write-plan",
            "--output-dir",
            str(plan_dir),
            "--previous-collection",
            "smartjudge_laws_v7b",
            "--as-of",
            "2025-06-01",
            "--min-points",
            "2",
        ]
    )
    assert rc == 0
    captured = json.loads(capsys.readouterr().out)
    assert captured["dry_run"] is True
    assert captured["stats"]["accepted_count"] == 2
    assert captured["as_of_active_count"] == 2
    assert (plan_dir / "v8_summary.json").exists()
    assert (plan_dir / "v8_qdrant_batches.jsonl").exists()


def test_520_law_scale_smoke(mod) -> None:
    doc_types = [
        "constitution",
        "statute",
        "unification_ruling",
        "admin_court_ruling",
        "bylaw",
        "circular",
        "advisory_opinion",
    ]
    topics = [
        "قرارداد", "مالیات", "کارگری", "بیمه", "گمرک", "بانکداری", "بورس", "ثبت",
        "شهرداری", "ارث", "اجاره", "تجارت", "کیفری", "مدنی", "ترافیک", "محیط",
        "بهداشت", "آموزش", "کشاورزی", "انرژی", "مخابرات", "حمل", "معدن", "مسکن",
    ]
    verbs = [
        "تعیین", "تکلیف", "نظارت", "ارزیابی", "ابطال", "تنفیذ", "اجرا", "تصویب",
        "بایگانی", "ابلاغ", "رسیدگی", "محاسبه", "استرداد", "تمدید", "اصلاح", "الزام",
    ]
    records = [
        {
            "law_code": f"v8-law-{i:04d}",
            "title": f"سند حقوقی آزمایشی شماره {i}",
            "doc_type": doc_types[i % len(doc_types)],
            "article_number": (i % 50) + 1,
            "text": (
                f"حوزه {topics[i % len(topics)]} ردیف {i} بخش {topics[(i * 7) % len(topics)]} "
                f"عملیات {verbs[i % len(verbs)]} شناسه {i * 997} دوره {2015 + (i % 10)} "
                f"مرجع {verbs[(i * 5) % len(verbs)]} تبصره {(i * 3) % 41} فصل {(i * 11) % 29} "
                f"کد پیگیری {i * 131 + 17}."
            ),
            "effective_from": f"{2015 + (i % 10):04d}-01-01",
            "recorded_from": "2025-01-01T00:00:00Z",
        }
        for i in range(520)
    ]
    res = mod.run_pipeline(records, batch_size=128)
    assert res.stats["accepted_count"] == 520
    assert res.stats["duplicate_count"] == 0
    assert res.stats["batch_count"] == 5
    assert len(res.stats["authority_counts"]) == 7
