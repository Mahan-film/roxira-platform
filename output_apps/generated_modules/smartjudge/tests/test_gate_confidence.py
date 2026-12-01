"""Abstention gate confidence is on a 0-1 scale; Persian suffix stemming in token overlap."""

from output_apps.generated_modules.smartjudge import abstention_gate as ag
from output_apps.generated_modules.smartjudge.legal_graph import retrieval_boost as rb


def _decide(rows, query="سوال حقوقی"):
    conf = ag.top_gate_confidence(rows)
    return ag.evaluate_abstention_gate(
        query,
        retrieved_chunks=rows,
        rerank_score=conf,
        require_grounding=True,
        enforce_authority_tier=False,
    )


def test_paraphrase_with_high_vector_score_answers():
    rows = [{"law_name": "قانون مدنی", "article_no": "1", "score": 0, "vector_score": 0.72}]
    assert ag.top_gate_confidence(rows) == 0.72
    assert _decide(rows).should_abstain is False


def test_junk_with_single_shared_token_and_low_vector_abstains():
    rows = [{"law_name": "قانون کار", "article_no": "7", "score": 1, "vector_score": 0.12}]
    assert ag.top_gate_confidence(rows) < ag.DEFAULT_RERANK_THRESHOLD
    d = _decide(rows)
    assert d.should_abstain is True
    assert d.reason == "low_score"


def test_no_rows_abstains():
    assert ag.top_gate_confidence([]) is None
    d = _decide([])
    assert d.should_abstain is True
    assert d.reason == "low_score"


def test_enough_overlap_without_vector_score_answers():
    rows = [{"law_name": "قانون چک", "article_no": "3", "score": 3}]
    assert ag.top_gate_confidence(rows) == 0.75
    assert _decide(rows).should_abstain is False


def test_rerank_score_wins_over_other_signals():
    rows = [{"rerank_score": 0.2, "score": 9, "vector_score": 0.9}]
    assert ag.top_gate_confidence(rows) == 0.2
    assert _decide(rows).should_abstain is True


def test_rows_without_any_score_are_not_penalised():
    rows = [{"law_name": "قانون مدنی", "article_no": "10"}]
    assert ag.top_gate_confidence(rows) is None
    assert _decide(rows).should_abstain is False


def test_overlap_full_is_configurable(monkeypatch):
    rows = [{"score": 1}]
    monkeypatch.setenv(ag.ENV_GATE_OVERLAP_FULL, "2")
    assert ag.top_gate_confidence(rows) == 0.5
    monkeypatch.setenv(ag.ENV_GATE_OVERLAP_FULL, "bad")
    assert ag.top_gate_confidence(rows) == 0.25


def test_confidence_is_capped_at_one():
    assert ag.top_gate_confidence([{"score": 50}]) == 1.0
    assert ag.top_gate_confidence([{"vector_score": 1.4}]) == 1.0


def test_suffix_stemming_matches_legal_variants():
    assert rb.lexical_overlap("مهلت تجدیدنظرخواهی چقدر است", "مهلت تجدیدنظر بیست روز است") >= 2
    assert rb.tokens("تجدیدنظرخواهی") == rb.tokens("تجدیدنظر")
    assert rb.tokens("مجازات") == rb.tokens("مجاز")
    assert rb.tokens("قراردادها") == rb.tokens("قرارداد")
    assert rb.tokens("دادخواهی") == {"دادخواهی"}
