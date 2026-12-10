"""Phone-line answer policy for Smart Judge (voice mode, phone-gateway identity only).

The caller hears a short spoken answer, not a written one. This module holds the pure,
offline-testable pieces: the prompt addendum, the token budget, the sentence cap, the markdown
strip and the fallback line used when retrieval abstains. It imports nothing from
``smartjudge_module`` (no cycle) and never touches legal content: it only shortens and cleans.

The phone agent (``services/voice_phone_agent/src/brain.ts``) enforces the same cap on the
streamed sentences, because the caller hears the SSE deltas and not ``spoken_reply``.
Numbers stay as digits here on purpose: the TTS sidecar speaks them as words
(``persian_spoken_normaliser``), and the server rule "Latin digits only" stays unchanged.
"""

from __future__ import annotations

import re

# Same value as PHONE_MAX_SENTENCES in services/voice_phone_agent/src/config.ts.
PHONE_MAX_SENTENCES = 3
# Added to VOICE_SYSTEM_PROMPT for the phone gateway only. Draft wording: the owners and the
# lawyer confirm caller-facing text (HUB-ANSWER on #965, 2026-11-23).
PHONE_STYLE_INSTRUCTION = (
    "این گفتگو تلفنی است و پاسخ شنیده می‌شود، نه خوانده؛ دستورهای این بند دربارهٔ طول و شکل پاسخ بر هر دستور دیگری مقدم است. "
    "حداکثر سه جملهٔ کوتاه و روان بگو، مثل یک وکیل مهربان که پشت تلفن حرف می‌زند؛ "
    "اول نتیجه را بگو و مقدمه یا خوش‌وبش تکراری نیاور. "
    "از فهرست، شماره‌گذاری، سرتیتر، ستاره و هر علامت نوشتاری استفاده نکن. "
    "نام قانون و شمارهٔ ماده را در جمله بیاور، ولی بیشتر از یک یا دو شماره نگو."
)

# Said when retrieval abstains and the server has no usable message of its own. Draft wording.
PHONE_ABSTAIN_FALLBACK = (
    "برای این سؤال متن قانونی قابل‌اتکایی در منابع من پیدا نشد. "
    "اگر جزئیات بیشتری بگویید دوباره بررسی می‌کنم، و برای تصمیم نهایی با یک وکیل مشورت کنید."
)

_MAX_ABSTAIN_CHARS = 260

_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_URL_RE = re.compile(r"https?://\S+")
_BRACKET_TAG_RE = re.compile(r"\[[^\]]*(?:فاقد|ماده|تأییدنشده|تاییدنشده)[^\]]*\]")
_MARKUP_RE = re.compile(r"[*#_`>|~]")
_LIST_MARK_RE = re.compile(r"^\s*(?:[-•]|\d{1,2}[.)])\s+", re.MULTILINE)
_WS_RE = re.compile(r"\s+")
# Sentence end: . ! ? ؟ ۔ followed by space or end ("1.5" and "1403/10/12" have no space after the dot).
_SENTENCE_END_RE = re.compile(r"[.!?؟۔]+(?=\s|$)")
# A dot closing a dotted abbreviation or a single letter ("ق.م.", "م.") is not a sentence end.
_ABBREV_RE = re.compile(r"^(?:[^\W\d_]\.)*[^\W\d_]$")


def _is_abbreviation_dot(text: str, end_match: "re.Match[str]") -> bool:
    if end_match.group() != ".":
        return False
    words = text[: end_match.start()].split()
    return bool(words) and bool(_ABBREV_RE.match(words[-1]))


def strip_markup(text: str) -> str:
    """Markdown, links, bracket tags and list markers out; one line of plain words."""
    if not text:
        return ""
    t = _LINK_RE.sub(r"\1", str(text))
    t = _URL_RE.sub("", t)
    t = _BRACKET_TAG_RE.sub("", t)
    t = _LIST_MARK_RE.sub("", t)
    t = _MARKUP_RE.sub(" ", t)
    return _WS_RE.sub(" ", t).strip()


def limit_sentences(text: str, max_sentences: int = PHONE_MAX_SENTENCES) -> str:
    """Keep the first ``max_sentences`` sentences. Text without a sentence mark is returned whole."""
    if not text or max_sentences <= 0:
        return text or ""
    count = 0
    for match in _SENTENCE_END_RE.finditer(text):
        if _is_abbreviation_dot(text, match):
            continue
        count += 1
        if count >= max_sentences:
            return text[: match.end()].strip()
    return text.strip()


def shape_phone_reply(text: str, max_sentences: int = PHONE_MAX_SENTENCES) -> str:
    """The text a phone caller should hear: plain words, at most ``max_sentences`` sentences."""
    return limit_sentences(strip_markup(text), max_sentences)


def phone_abstain_reply(message: str | None) -> str:
    """Spoken line for an abstention. The server's own message is kept when it is short and plain."""
    spoken = shape_phone_reply(message or "")
    if not spoken or len(spoken) > _MAX_ABSTAIN_CHARS:
        return PHONE_ABSTAIN_FALLBACK
    return spoken
