"""Offline adversarial unit tests for T246 deterministic post-answer verifier (#985)."""


def _verify():
    from output_apps.generated_modules.smartjudge.post_answer_verifier import verify_post_answer
    return verify_post_answer


def test_valid_grounded_answer_passes_and_emits_sse_event():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "10",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "valid_from": "1307/02/18",
            "summary": "طبق ماده ۱۰ قانون مدنی مهلت اعتراض ۲۰ روز است.",
        }
    ]
    res = verify(
        "بر اساس ماده ۱۰ قانون مدنی مهلت اعتراض ۲۰ روز است.",
        chunks,
        cited_items=[{"law_name": "قانون مدنی", "article_no": "10"}],
        as_of_date="1405/09/04",
    )
    assert res.passed is True
    assert res.action == "pass"
    assert res.reasons == []
    evt = res.to_sse_event()
    assert evt["event"] == "verification"
    assert evt["data"]["passed"] is True


def test_catches_phantom_citation():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "10",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "summary": "قراردادهای خصوصی نافذ است.",
        }
    ]
    res = verify(
        "طبق ماده ۹۹۹ قانون مدنی قرارداد نافذ است.",
        chunks,
        cited_items=[{"law_name": "قانون مدنی", "article_no": "999"}],
    )
    assert res.passed is False
    assert "phantom_citation" in res.reasons
    assert len(res.phantom_citations) == 1


def test_catches_wrong_deadline_or_ungrounded_number():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون آیین دادرسی مدنی",
            "article_no": "336",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "summary": "مهلت تجدیدنظرخواهی ۲۰ روز است.",
        }
    ]
    res = verify("مهلت تجدیدنظرخواهی ۶۰ روز است.", chunks)
    assert res.passed is False
    assert "ungrounded_number" in res.reasons
    assert "60" in res.ungrounded_numbers
    assert res.action == "regenerate_quote_only"


def test_catches_repealed_or_out_of_date_chunk():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون قدیم",
            "article_no": "5",
            "authority_tier": 1,
            "status": "repealed",
            "valid_from": "1350/01/01",
            "valid_to": "1390/01/01",
            "summary": "حکم منسوخ‌شده با عدد ۵.",
        }
    ]
    res = verify("طبق ماده ۵ قانون قدیم", chunks, as_of_date="1405/09/04")
    assert res.passed is False
    assert "repealed_or_out_of_date" in res.reasons
    assert res.action == "abstain"


def test_catches_unofficial_only_authority():
    verify = _verify()
    chunks = [
        {
            "law_name": "شرح حقوقی",
            "article_no": "1",
            "authority_tier": 3,
            "status": "enacted",
            "summary": "تفسیر غیررسمی ماده ۱.",
        }
    ]
    res = verify("تفسیر ماده ۱", chunks, require_authoritative=True)
    assert res.passed is False
    assert "no_authoritative_source" in res.reasons
    assert res.has_authoritative_source is False
    assert res.action == "abstain"



def test_mixed_valid_and_repealed_chunks_blocks_citation_to_repealed_law():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "10",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "valid_from": "1307/02/18",
            "summary": "طبق ماده ۱۰ قانون مدنی قراردادهای خصوصی نافذ است.",
        },
        {
            "law_name": "قانون مجازات عمومی قدیم",
            "article_no": "638",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "repealed",
            "valid_from": "1304/01/01",
            "valid_to": "1392/02/01",
            "summary": "ماده ۶۳۸ قانون مجازات عمومی قدیم منسوخ شده است.",
        },
    ]
    res = verify(
        "طبق ماده ۶۳۸ قانون مجازات عمومی قدیم و ماده ۱۰ قانون مدنی عمل می‌شود.",
        chunks,
        cited_items=[
            {"law_name": "قانون مدنی", "article_no": "10"},
            {"law_name": "قانون مجازات عمومی قدیم", "article_no": "638"},
        ],
        as_of_date="1405/09/04",
    )
    assert res.passed is False
    assert "cited_repealed_law" in res.reasons
    assert res.action == "abstain"
    assert len(res.cited_repealed_laws) >= 1
    assert res.to_sse_event()["data"]["cited_repealed_laws_count"] >= 1


def test_mixed_chunks_repealed_article_in_text_without_cited_items_still_abstains():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "10",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "summary": "ماده ۱۰ قانون مدنی نافذ است.",
        },
        {
            "law_name": "قانون منسوخ",
            "article_no": "42",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "repealed",
            "summary": "حکم منسوخ ماده ۴۲.",
        },
    ]
    res = verify("مطابق ماده ٤٢ قانون منسوخ حکم صادر می‌شود.", chunks)
    assert res.passed is False
    assert "cited_repealed_law" in res.reasons
    assert res.action == "abstain"


def test_catches_phantom_article_reference_even_when_number_appears_as_duration():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون آیین دادرسی مدنی",
            "article_no": "336",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "summary": "طبق ماده ۳۳۶ مهلت تجدیدنظرخواهی ۲۰ روز است.",
        }
    ]
    res = verify("طبق ماده ۲۰ قانون آیین دادرسی مدنی مهلت ۲۰ روز است.", chunks)
    assert res.passed is False
    assert "phantom_article_reference" in res.reasons
    assert "20" in res.phantom_article_references
    assert res.action == "regenerate_quote_only"


def test_valid_answer_with_persian_and_arabic_indic_article_digits_passes():
    verify = _verify()
    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "219",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "summary": "عقودی که بر طبق قانون واقع شده باشد لازم‌الاجراست.",
        },
        {
            "law_name": "قانون منسوخ",
            "article_no": "99",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "repealed",
            "summary": "حکم منسوخ ماده ۹۹.",
        },
    ]
    res = verify(
        "بر اساس ماده ٢١٩ قانون مدنی عقود قانونی لازم‌الاجراست.",
        chunks,
        cited_items=[{"law_name": "قانون مدنی", "article_no": "۲۱۹"}],
    )
    assert res.passed is True
    assert res.action == "pass"
    assert res.cited_repealed_laws == []
    assert res.phantom_article_references == []
