"""Offline tests: situation-check prompt rule and tenant-eviction query expansion. No I/O."""

import importlib

Q = "سلام، صاحبخونه میخواد منو از خونه بیرون کنه ولی هنوز سه ماه از قراردادم مونده. چیکار کنم؟"


def _pl():
    return importlib.import_module("output_apps.generated_modules.smartjudge.prompt_library")


def _rb():
    return importlib.import_module("output_apps.generated_modules.smartjudge.legal_graph.retrieval_boost")


def test_grounded_prompts_contain_situation_check():
    pl = _pl()
    for prompt in (
        pl.build_system_prompt([], True, Q),
        pl.build_text_prompt_basic(True, Q),
    ):
        assert "بررسی تطابق وضعیت" in prompt
        assert "شمارهٔ ماده" in prompt


def test_ungrounded_prompt_has_no_situation_check():
    assert "بررسی تطابق وضعیت" not in _pl().build_text_prompt_basic(False, Q)


def test_rewrite_expands_tenant_eviction_query():
    out = _rb().rewrite_query(Q)
    assert out.startswith(Q)
    for term in ("دستور تخلیه", "مورد اجاره", "موجر", "مستاجر"):
        assert term in out


def test_rewrite_leaves_unrelated_query_unchanged():
    q = "مجازات سرقت چیست؟"
    assert _rb().rewrite_query(q) == q
