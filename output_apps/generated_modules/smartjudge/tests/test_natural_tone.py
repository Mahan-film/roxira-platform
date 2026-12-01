"""Offline tests for the conversational-tone layer (prompt style, soft abstentions, citation labels). No network, no LLM."""

from output_apps.generated_modules.smartjudge import abstention_gate as ag
from output_apps.generated_modules.smartjudge import chat_fast
from output_apps.generated_modules.smartjudge import chat_safety as cs
from output_apps.generated_modules.smartjudge import llm_gateway as gw
from output_apps.generated_modules.smartjudge import prompt_library as pl

HEADINGS = ("«خلاصه پاسخ»", "«مبنای قانونی»", "«نکات عملی»", "«هشدار مشورتی»")


def test_text_prompt_is_conversational_without_forced_headings():
    for prompt in (pl.build_system_prompt([], True, "مهلت تجدیدنظر چقدر است"), pl.build_text_prompt_basic(True)):
        assert "وکیل باتجربه" in prompt and "سرتیتر" in prompt
        assert not any(h in prompt for h in HEADINGS)
        assert "الزامی است و باید دقیقاً" not in prompt
        assert "هرگز شمارهٔ ماده" in prompt  # grounding stays strict


def test_one_short_disclaimer_rules():
    grounded = pl.build_system_prompt([], True, "x")
    assert "یک جملهٔ کوتاه" in grounded
    ungrounded = pl.build_system_prompt([], False, "x")
    assert "هشدار یا سلب مسئولیت جداگانه ننویس" in ungrounded  # server adds notice + disclaimer
    assert pl.MAX_CLARIFYING_QUESTIONS == 1


def test_multi_domain_guidance_is_prose_not_template():
    text = "شکایت کیفری کلاهبرداری و دادخواست مطالبه خسارت قرارداد"
    prompt = pl.build_system_prompt(pl.detect_domains(text), True, text)
    assert "ساختار پاسخ الزامی است" not in prompt and "نه با قالب ثابت" in prompt


def test_abstention_messages_are_soft_and_hide_scores():
    chunks = [{"title": "ماده 1", "summary": "x"}]
    low = ag.evaluate_abstention_gate("حقوق کارگران چیست؟", chunks, rerank_score=0.2, rerank_threshold=0.35)
    assert low.should_abstain and "0.20" not in low.message and "0.35" not in low.message
    empty = ag.evaluate_abstention_gate("چک چیست؟", [], rerank_score=None)
    assert empty.should_abstain and "پیدا نکردم" in empty.message


def test_notices_are_natural_but_keep_substance():
    assert "هوش مصنوعی" in cs.CHAT_DISCLAIMER and "وکیل" in cs.CHAT_DISCLAIMER
    assert "دانش حقوقی عمومی" in cs.GENERAL_KNOWLEDGE_NOTICE
    assert "اشتراک" in gw.UPSELL_MESSAGE


def test_context_lines_carry_law_name_and_article():
    rows = [
        {"title": "سند حقوقی 12", "law_name": "قانون مدنی", "article_no": "1082", "summary": "مهر"},
        {"title": "قانون صدور چک - ماده 7", "law_name": "قانون صدور چک", "article_no": "7", "summary": "چک"},
        {"title": "فقط عنوان", "summary": "s"},
    ]
    out = chat_fast.context_lines(rows, top_k=5, summary_chars=50).splitlines()
    assert "قانون مدنی" in out[0] and "ماده 1082" in out[0]
    assert out[1].startswith("- قانون صدور چک - ماده 7:")  # nothing duplicated
    assert out[2].startswith("- فقط عنوان:")


def test_strip_leaked_reasoning_without_headings():
    leaked = ("Need answer in Persian, natural tone. The user asks about rent notice and we should cite law.\n"
              "طبق قانون روابط موجر و مستأجر، موجر باید پیش از تخلیه اخطار بدهد.")
    assert gw.strip_leaked_reasoning(leaked).startswith("طبق قانون")
    clean = "سلام، بله می‌توانید این کار را بکنید و نگران نباشید."
    assert gw.strip_leaked_reasoning(clean) == clean
