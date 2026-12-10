"""Offline tests: phone-line answer policy (short, plain, spoken), wired for the phone gateway only."""
import asyncio
from types import SimpleNamespace

from output_apps.generated_modules.smartjudge import (
    chat_auth,
    chat_fast,
    phone_voice_policy as pvp,
    smartjudge_module as sj,
)

KEY = "k" * 40
LONG_MD = (
    "**پاسخ کوتاه:** مهلت تجدیدنظر بیست روز است. طبق ماده 336 قانون آیین دادرسی مدنی [ماده 336] شروع آن ابلاغ رأی است.\n"
    "1. نکته اول درباره مقیم خارج.\n- نکته دوم درباره وکیل.\nبرای جزئیات به https://example.com مراجعه کنید."
)


def test_strip_markup_removes_markdown_links_lists_and_tags():
    out = pvp.strip_markup(LONG_MD)
    for bad in ("*", "#", "[", "]", "http", "- ", "1. "):
        assert bad not in out, bad
    assert "مهلت تجدیدنظر بیست روز است." in out


def test_limit_sentences_caps_at_three_and_keeps_numbers():
    assert pvp.limit_sentences("یک. دو. سه. چهار. پنج.", 3) == "یک. دو. سه."
    # a decimal or a date is not a sentence end; no mark at all -> whole text
    text = "بند 1.5 ماده 10 مصوب 1403/10/12 است؛ ادامه دارد"
    assert pvp.limit_sentences(text, 1) == text
    assert pvp.limit_sentences("الف؟ ب! ج. د.", 2) == "الف؟ ب!"
    assert pvp.limit_sentences("", 3) == ""


def test_shape_phone_reply_is_plain_and_at_most_three_sentences():
    out = pvp.shape_phone_reply(LONG_MD)
    assert pvp.limit_sentences(out, pvp.PHONE_MAX_SENTENCES) == out
    assert "336" in out and "نکته دوم" not in out


def test_phone_abstain_reply_keeps_short_message_and_falls_back_otherwise():
    short = "اطلاعات کافی پیدا نکردم. جزئیات بیشتری بگویید."
    assert pvp.phone_abstain_reply(short) == short
    assert pvp.phone_abstain_reply("") == pvp.PHONE_ABSTAIN_FALLBACK
    assert pvp.phone_abstain_reply(None) == pvp.PHONE_ABSTAIN_FALLBACK
    assert pvp.phone_abstain_reply("الف " * 200) == pvp.PHONE_ABSTAIN_FALLBACK


def test_prompt_addendum_says_three_sentences_no_markup_and_takes_precedence():
    p = pvp.PHONE_STYLE_INSTRUCTION
    assert "سه جمله" in p and "فهرست" in p and "مقدم" in p
    # the clarifying-question policy for the phone is an owner decision (#965); the addendum does not set it
    assert "روشن‌کننده" not in p


def _run_phone_turn(monkeypatch, *, gateway: bool, reply: str, abstain=None):
    monkeypatch.setenv("SMARTJUDGE_PHONE_GATEWAY_KEY", KEY)
    user = chat_auth.authenticate({"x-phone-gateway-key": KEY}) if gateway else chat_auth.ANONYMOUS
    seen = {}

    async def fake_kg(q, limit=5, meta_out=None):
        return [{
            "title": "ماده ۳۳۶ قانون آیین دادرسی مدنی", "summary": "مهلت تجدیدنظر بیست روز است.",
            "match_level": "EXACT", "is_active": True, "source_tier": "official", "category": "LAW",
        }], []

    async def fake_llm(messages, tier, is_voice, max_tokens, temperature, emit, **kw):
        seen["system"] = messages[0]["content"]
        seen["max_tokens"] = max_tokens
        return chat_fast.StreamOutcome(text=reply), None

    monkeypatch.setattr(sj, "aquery_knowledge_graph", fake_kg)
    monkeypatch.setattr(sj, "_llm_stream_answer", fake_llm)
    monkeypatch.setattr(sj, "_use_llm_router", lambda: False)
    monkeypatch.setattr(sj, "_gateway_ready", lambda: True)  # no real key: the LLM call itself is faked
    monkeypatch.setattr(chat_auth, "decr", lambda k: 0)
    if abstain is not None:
        monkeypatch.setattr(
            sj._abstention_gate, "evaluate_abstention_gate",
            lambda *a, **k: SimpleNamespace(should_abstain=True, message=abstain, reason="test"),
        )
    req = SimpleNamespace(headers={}, client=SimpleNamespace(host="127.0.0.1"))
    payload = {"message": "مهلت تجدیدنظر چقدر است؟", "is_voice_mode": True, "channel": "voice"}
    body = asyncio.run(sj._consult_core(payload, req, user))
    return body, seen


def test_gateway_voice_turn_gets_phone_prompt_budget_and_short_spoken_reply(monkeypatch):
    body, seen = _run_phone_turn(monkeypatch, gateway=True, reply=LONG_MD)
    assert isinstance(body, dict), body
    assert pvp.PHONE_STYLE_INSTRUCTION in seen["system"]
    assert seen["max_tokens"] == 200  # the voice budget is unchanged: the sentence cap does the shortening
    spoken = body["spoken_reply"]
    assert "*" not in spoken and "http" not in spoken and "نکته دوم" not in spoken
    assert pvp.limit_sentences(spoken, pvp.PHONE_MAX_SENTENCES) == spoken


def test_anonymous_voice_turn_is_unchanged(monkeypatch):
    body, seen = _run_phone_turn(monkeypatch, gateway=False, reply=LONG_MD)
    assert isinstance(body, dict), body
    assert pvp.PHONE_STYLE_INSTRUCTION not in seen["system"]
    assert seen["max_tokens"] == 200


def test_gateway_abstention_is_a_short_spoken_fallback(monkeypatch):
    body, _ = _run_phone_turn(monkeypatch, gateway=True, reply="x", abstain="**متن** " + "طولانی " * 100)
    assert body["abstained"] is True
    assert body["reply"] == pvp.PHONE_ABSTAIN_FALLBACK


def test_abbreviation_dots_are_not_sentence_ends():
    text = "طبق ماده 10 ق.م. مهلت بیست روز است. این مهلت از ابلاغ شروع می‌شود. برای مقیم خارج دو ماه است. چهارم."
    assert pvp.limit_sentences(text, 3) == "طبق ماده 10 ق.م. مهلت بیست روز است. این مهلت از ابلاغ شروع می‌شود. برای مقیم خارج دو ماه است."
    assert pvp.limit_sentences("بند م. را ببینید. دوم. سوم.", 2) == "بند م. را ببینید. دوم."


def test_catalog_voice_answer_keeps_ruling_number_and_date_for_the_phone():
    from output_apps.generated_modules.smartjudge import catalog_intent

    row = {"number": "805", "date": "1403/10/12", "subject": "تعیین تکلیف ق.م. مهریه در دوران عقد", "source_tier": "official"}
    full = catalog_intent.format_deterministic_answer([row], target="unity_supreme_court", is_voice=True)
    spoken = pvp.shape_phone_reply(full)
    assert "805" in spoken and "1403/10/12" in spoken and "مهریه" in spoken
    assert spoken == pvp.strip_markup(full)  # nothing of a catalog answer is lost to the cap
