"""GPL-free LiveKit SIP Persian legal voice turn manager and TTFT controller (R43).

Pure Python stdlib + asyncio controller designed for the permissive
``livekit-server`` (Apache-2.0) + ``livekit-sip`` (Apache-2.0) voice stack:
- Zero copyleft (GPL/LGPL/AGPL/SSPL) telephony dependencies.
- Mandatory legal-information spoken disclaimer gate before any legal Q&A.
- Speculative STT-hedge racing with clean sibling cancellation.
- Strict ``< 1500 ms`` TTFT budget tracker that falls back from the primary
  model role to the fast model role resolved exclusively through
  ``model_registry.py`` (zero hardcoded model IDs).
- Immediate barge-in cancellation that aborts in-flight LLM/TTS work and
  prevents stale turn audio from leaking after interruption.
- Spoken Persian legal answer formatter that verifies citations fail-closed,
  strips unverified/repealed references, caps replies at 3 sentences, and
  converts digits/statutes/dates into TTS-ready spoken Persian words.

This module makes no network calls and imports no heavyweight SDKs.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import pathlib
import re
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import (
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Dict,
    List,
    Mapping,
    Optional,
    Sequence,
    Tuple,
)

from output_apps.generated_modules.smartjudge import model_registry
from output_apps.generated_modules.smartjudge.persian_norm import (
    normalize_persian_search,
)
from output_apps.generated_modules.smartjudge.persian_spoken_normaliser import (
    StreamingClauseFlusher,
    normalize_persian_speech,
    to_latin_digits,
)
from output_apps.generated_modules.smartjudge.phone_voice_policy import (
    PHONE_ABSTAIN_FALLBACK,
    PHONE_MAX_SENTENCES,
    limit_sentences,
    strip_markup,
)
from output_apps.generated_modules.smartjudge.post_answer_verifier import (
    VerificationResult,
    verify_post_answer,
)
from output_apps.generated_modules.smartjudge.security.pii_scrubber import (
    scrub_pii_with_counts,
)

logger = logging.getLogger("smartjudge.voice.gpl_free_sip_turn_manager")

# ---------------------------------------------------------------------------
# Permissive-only SIP stack manifest & validation (R43)
# ---------------------------------------------------------------------------

ALLOWED_SIP_LICENCES: frozenset[str] = frozenset(
    {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"}
)

FORBIDDEN_TELEPHONY_PACKAGES: frozenset[str] = frozenset(
    {
        "asterisk",
        "kamailio",
        "opensips",
        "drachtio",
        "sofia-sip",
        "drachtio/sofia-sip",
        "freeswitch-gpl",
        "redis-8",
    }
)

SIP_STACK_MANIFEST: tuple[dict[str, str], ...] = (
    {"name": "livekit-server", "licence": "Apache-2.0", "role": "webrtc_sfu"},
    {"name": "livekit-sip", "licence": "Apache-2.0", "role": "sip_gateway"},
    {"name": "sherpa-onnx", "licence": "Apache-2.0", "role": "local_tts"},
    {"name": "faster-whisper", "licence": "MIT", "role": "local_stt"},
)


def validate_stack_manifest(
    components: Sequence[Mapping[str, Any]],
) -> List[str]:
    """Validate telephony/voice stack components are strictly permissive.

    Returns the list of validated component names. Raises ``ValueError`` on
    empty manifest, missing licence, non-permissive licence, or forbidden
    copyleft package names (fail-closed).
    """
    if not components:
        raise ValueError("SIP stack manifest must not be empty")

    validated: List[str] = []
    for entry in components:
        name = str(entry.get("name") or "").strip()
        licence = str(entry.get("licence") or "").strip()
        if not name:
            raise ValueError("SIP stack component is missing 'name'")
        lower_name = name.lower()
        for forbidden in FORBIDDEN_TELEPHONY_PACKAGES:
            if forbidden in lower_name:
                raise ValueError(
                    f"forbidden copyleft/non-permissive telephony package: {name!r}"
                )
        if licence not in ALLOWED_SIP_LICENCES:
            raise ValueError(
                f"disallowed licence {licence!r} for component {name!r}; "
                f"allowed={sorted(ALLOWED_SIP_LICENCES)}"
            )
        validated.append(name)
    return validated


# ---------------------------------------------------------------------------
# Spoken legal-information disclaimer gate
# ---------------------------------------------------------------------------

DEFAULT_TTFT_BUDGET_MS = 1500.0
DEFAULT_STT_HEDGE_DELAY_MS = 250.0
DEFAULT_LLM_FALLBACK_THRESHOLD_MS = 900.0
DEFAULT_MIN_FALLBACK_BUDGET_MS = 150.0

LEGAL_DISCLAIMER_TEXT_FA = (
    "این تماس صرفاً اطلاعات عمومی حقوقی ارائه می‌دهد و جایگزین مشاوره یا وکالت رسمی دادگستری نیست. "
    "برای ادامه و دریافت پاسخ، لطفاً بگویید بله یا موافقم، یا عدد یک را فشار دهید."
)

LEGAL_DISCLAIMER_DECLINED_FA = (
    "بدون تأیید توضیح قانونی امکان ادامه پرسش و پاسخ حقوقی وجود ندارد. سپاس از تماس شما."
)

_NEGATIVE_MARKERS: tuple[str, ...] = (
    "موافق نیستم",
    "نمیخواهم",
    "نمی‌خواهم",
    "نمی پذیرم",
    "نمی‌پذیرم",
    "تایید نمیکنم",
    "تایید نمی‌کنم",
    "قبول ندارم",
    "نه",
    "خیر",
    "لغو",
    "انصراف",
    "disagree",
    "decline",
    "cancel",
    "no",
    "nope",
    "stop",
)

_AFFIRMATIVE_MARKERS: tuple[str, ...] = (
    "بله",
    "بلی",
    "اره",
    "موافقم",
    "تایید",
    "قبول",
    "ادامه",
    "باشه",
    "yes",
    "agree",
    "confirm",
    "accept",
    "ok",
    "okay",
    "continue",
)

_BOUNDARY_WORD_RE_CACHE: Dict[str, re.Pattern[str]] = {}


def _has_marker(normalized_text: str, marker: str) -> bool:
    pat = _BOUNDARY_WORD_RE_CACHE.get(marker)
    if pat is None:
        escaped = re.escape(marker)
        pat = re.compile(rf"(?:^|[\s،,.;:!?؟؛]){escaped}(?:$|[\s،,.;:!?؟؛])")
        _BOUNDARY_WORD_RE_CACHE[marker] = pat
    return bool(pat.search(normalized_text))


def is_disclaimer_affirmative(utterance: str | None) -> bool:
    """Return True only when caller explicitly consents to the disclaimer.

    Fail-closed: blank text, ambiguous speech, or any negation returns False.
    """
    if not utterance:
        return False
    norm = normalize_persian_search(utterance).lower()
    if not norm:
        return False
    for neg in _NEGATIVE_MARKERS:
        if " " in neg:
            if neg in norm:
                return False
        elif _has_marker(norm, neg):
            return False
    for pos in _AFFIRMATIVE_MARKERS:
        if _has_marker(norm, pos):
            return True
    return False


def is_disclaimer_dtmf_affirmative(digit: str | None) -> bool:
    """Only DTMF digit '1' acknowledges the spoken legal disclaimer."""
    if digit is None:
        return False
    return to_latin_digits(str(digit)).strip() == "1"


# ---------------------------------------------------------------------------
# Enums & Dataclasses
# ---------------------------------------------------------------------------


class CallState(str, Enum):
    DISCLAIMER_PENDING = "disclaimer_pending"
    LISTENING = "listening"
    TRANSCRIBING = "transcribing"
    THINKING = "thinking"
    SPEAKING = "speaking"
    INTERRUPTED = "interrupted"
    ENDED = "ended"


class TurnStatus(str, Enum):
    OK = "ok"
    DISCLAIMER_REQUIRED = "disclaimer_required"
    DISCLAIMER_ACKNOWLEDGED = "disclaimer_acknowledged"
    DISCLAIMER_DECLINED = "disclaimer_declined"
    ABSTAINED = "abstained"
    CANCELLED = "cancelled"
    BUDGET_EXCEEDED = "budget_exceeded"
    STT_FAILED = "stt_failed"


@dataclass(frozen=True)
class TurnBudget:
    ttft_budget_ms: float = DEFAULT_TTFT_BUDGET_MS
    stt_hedge_delay_ms: float = DEFAULT_STT_HEDGE_DELAY_MS
    llm_fallback_threshold_ms: float = DEFAULT_LLM_FALLBACK_THRESHOLD_MS
    min_fallback_budget_ms: float = DEFAULT_MIN_FALLBACK_BUDGET_MS

    def __post_init__(self) -> None:
        if self.ttft_budget_ms <= 0:
            raise ValueError("ttft_budget_ms must be > 0")
        if self.stt_hedge_delay_ms <= 0 or self.stt_hedge_delay_ms >= self.ttft_budget_ms:
            raise ValueError("stt_hedge_delay_ms must be in (0, ttft_budget_ms)")
        if (
            self.llm_fallback_threshold_ms <= 0
            or self.llm_fallback_threshold_ms >= self.ttft_budget_ms
        ):
            raise ValueError("llm_fallback_threshold_ms must be in (0, ttft_budget_ms)")
        if self.min_fallback_budget_ms <= 0:
            raise ValueError("min_fallback_budget_ms must be > 0")


@dataclass(frozen=True)
class ModelRoleConfig:
    """Role names resolved through ``config/models.yaml`` via ``model_registry``."""

    primary_role: str = "strong"
    fast_role: str = "cheap"
    stt_primary_role: str = "stt_direct"
    stt_hedge_role: str = "stt"
    tts_role: str = "tts"
    sensitive: bool = True
    registry_path: Optional[pathlib.Path] = None


@dataclass(frozen=True)
class ResolvedVoiceModels:
    primary_llm_models: tuple[str, ...]
    fast_llm_models: tuple[str, ...]
    stt_primary_models: tuple[str, ...]
    stt_hedge_models: tuple[str, ...]
    tts_models: tuple[str, ...]


def resolve_voice_models(config: ModelRoleConfig) -> ResolvedVoiceModels:
    """Resolve model lists strictly via ``model_registry`` (zero hardcoded IDs).

    Honors ``config.sensitive`` via ``model_registry.models_for`` so customer
    case audio/text is never routed to ``non_sensitive_only`` or ``:free`` models.
    """
    path = config.registry_path
    primary = tuple(
        model_registry.models_for(config.primary_role, sensitive=config.sensitive, path=path)
    )
    fast = tuple(
        model_registry.models_for(config.fast_role, sensitive=config.sensitive, path=path)
    )
    stt_primary = tuple(model_registry.role_models(config.stt_primary_role, path=path))
    stt_hedge = tuple(model_registry.role_models(config.stt_hedge_role, path=path))
    tts = tuple(model_registry.role_models(config.tts_role, path=path))
    return ResolvedVoiceModels(
        primary_llm_models=primary,
        fast_llm_models=fast,
        stt_primary_models=stt_primary,
        stt_hedge_models=stt_hedge,
        tts_models=tts,
    )


@dataclass
class TTFTTelemetry:
    turn_id: int
    budget_ms: float
    stt_ms: float = 0.0
    llm_ttft_ms: float = 0.0
    total_ms: float = 0.0
    budget_exceeded: bool = False
    hedged_stt_launched: bool = False
    hedged_stt_won: bool = False
    llm_fallback_triggered: bool = False
    selected_role: str = ""
    selected_model: str = ""
    barge_in_cancelled: bool = False
    pii_redaction_counts: Dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class FormattedSpokenAnswer:
    text: str
    verified: bool
    abstained: bool
    sentence_count: int
    stripped_citations: tuple[str, ...]
    verification_action: str
    verification_reasons: tuple[str, ...]


@dataclass
class TurnResult:
    turn_id: int
    status: TurnStatus
    state: CallState
    spoken_text: str
    transcript_scrubbed: str = ""
    formatted_answer: Optional[FormattedSpokenAnswer] = None
    telemetry: Optional[TTFTTelemetry] = None
    blocked_reason: str = ""
    audio_chunks: List[bytes] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Spoken Persian legal answer formatter (fail-closed citation stripping)
# ---------------------------------------------------------------------------

_SENTENCE_END_RE = re.compile(r"[.!?؟۔]+(?=\s|$)")
_ABBREV_DOT_RE = re.compile(r"^(?:[^\W\d_]\.)*[^\W\d_]$")
_ARTICLE_REF_IN_SENTENCE_RE = re.compile(
    r"(?:^|[^\w\u0600-\u06FF])ماده(?:‌|‍|ٔ|ی|‌ی|\s)*\s*(\d+)"
)
_PLURAL_ARTICLES_IN_SENTENCE_RE = re.compile(
    r"(?:^|[^\w\u0600-\u06FF])مواد\s+(\d+(?:\s*(?:و|،|,|تا|-|–)\s*\d+)*)"
)
_NUMBER_TOKEN_RE = re.compile(r"\d+(?:[./]\d+)?")


def _split_sentences_preserve_abbrevs(text: str) -> List[str]:
    if not text:
        return []
    sentences: List[str] = []
    start = 0
    for match in _SENTENCE_END_RE.finditer(text):
        if match.group() == ".":
            words = text[start : match.start()].split()
            if words and _ABBREV_DOT_RE.match(words[-1]):
                continue
        seg = text[start : match.end()].strip()
        if seg:
            sentences.append(seg)
        start = match.end()
    tail = text[start:].strip()
    if tail:
        sentences.append(tail)
    return sentences


def _extract_sentence_article_numbers(sentence_ascii: str) -> set[str]:
    nums: set[str] = set()
    for m in _ARTICLE_REF_IN_SENTENCE_RE.finditer(sentence_ascii):
        nums.add(m.group(1))
    for m in _PLURAL_ARTICLES_IN_SENTENCE_RE.finditer(sentence_ascii):
        nums.update(re.findall(r"\d+", m.group(1)))
    return nums


def _extract_law_and_article_from_item(item: Mapping[str, Any]) -> tuple[str, str]:
    law_raw = str(item.get("law_name") or item.get("law") or item.get("title") or "")
    art_raw = str(item.get("article_no") or item.get("article") or item.get("number") or "")
    law_norm = normalize_persian_search(law_raw)
    m = re.search(r"\d+", to_latin_digits(art_raw))
    return law_norm, (m.group(0) if m else "")


def _count_spoken_sentences(text: str) -> int:
    return len(_split_sentences_preserve_abbrevs(text))


def _abstain_spoken(
    *,
    stripped: Sequence[str],
    action: str,
    reasons: Sequence[str],
) -> FormattedSpokenAnswer:
    spoken = normalize_persian_speech(to_latin_digits(PHONE_ABSTAIN_FALLBACK))
    return FormattedSpokenAnswer(
        text=spoken,
        verified=False,
        abstained=True,
        sentence_count=_count_spoken_sentences(spoken),
        stripped_citations=tuple(stripped),
        verification_action=action,
        verification_reasons=tuple(reasons),
    )


def format_spoken_legal_answer(
    answer_text: str,
    retrieved_chunks: Sequence[Dict[str, Any]],
    *,
    cited_items: Optional[Sequence[Dict[str, Any]]] = None,
    as_of_date: Optional[str] = None,
    max_sentences: int = PHONE_MAX_SENTENCES,
    require_authoritative: bool = True,
    verification_result: Optional[VerificationResult] = None,
) -> FormattedSpokenAnswer:
    """Format a verified Persian legal answer into concise spoken TTS text.

    Fail-closed contract:
    - If ``max_sentences`` is outside ``1..3``, raises ``ValueError``.
    - If ``answer_text`` or ``retrieved_chunks`` is empty, returns the spoken
      abstention fallback.
    - If ``verify_post_answer`` returns ``action == "abstain"`` (no authoritative
      source, repealed or out-of-date law cited), returns the spoken abstention
      fallback without speaking any unverified claim.
    - If ``verify_post_answer`` flags phantom article references, phantom
      citations, or ungrounded numbers, every sentence containing those items is
      stripped. If nothing remains, fails closed to the spoken abstention fallback.
    - Converts all digits (ASCII, Persian, Arabic-Indic), statutory references,
      legal abbreviations, and Jalali dates into spoken Persian words for TTS.
    """
    if max_sentences < 1 or max_sentences > PHONE_MAX_SENTENCES:
        raise ValueError(
            f"max_sentences must be between 1 and {PHONE_MAX_SENTENCES}, got {max_sentences}"
        )

    raw = (answer_text or "").strip()
    if not raw or not retrieved_chunks:
        return _abstain_spoken(
            stripped=(),
            action="abstain",
            reasons=("empty_answer_or_chunks",),
        )

    vr = verification_result or verify_post_answer(
        raw,
        retrieved_chunks,
        cited_items=cited_items,
        as_of_date=as_of_date,
        require_authoritative=require_authoritative,
    )

    if vr.action == "abstain":
        dropped_labels: List[str] = []
        for art in vr.phantom_article_references:
            dropped_labels.append(f"article:{art}")
        for item in vr.cited_repealed_laws:
            law, art = _extract_law_and_article_from_item(item)
            dropped_labels.append(f"repealed:{law}:{art}" if law else f"repealed:{art}")
        for item in vr.phantom_citations:
            law, art = _extract_law_and_article_from_item(item)
            dropped_labels.append(f"phantom:{law}:{art}" if law else f"phantom:{art}")
        return _abstain_spoken(
            stripped=dropped_labels,
            action=vr.action,
            reasons=vr.reasons,
        )

    plain = strip_markup(raw)
    if not plain:
        return _abstain_spoken(
            stripped=(),
            action="abstain",
            reasons=("empty_after_markup_strip",),
        )

    bad_articles = {
        re.sub(r"\D+", "", to_latin_digits(a))
        for a in vr.phantom_article_references
        if to_latin_digits(a).strip()
    }
    bad_numbers = {
        to_latin_digits(n).strip()
        for n in vr.ungrounded_numbers
        if to_latin_digits(n).strip()
    }
    bad_citation_pairs: List[Tuple[str, str]] = []
    for item in vr.phantom_citations:
        bad_citation_pairs.append(_extract_law_and_article_from_item(item))

    kept_sentences: List[str] = []
    stripped_citations: List[str] = []

    for sentence in _split_sentences_preserve_abbrevs(plain):
        sent_ascii = to_latin_digits(sentence)
        sent_norm = normalize_persian_search(sentence)
        sent_articles = _extract_sentence_article_numbers(sent_ascii)
        sent_numbers = set(_NUMBER_TOKEN_RE.findall(sent_ascii))

        reasons_for_drop: List[str] = []
        for art in sorted(sent_articles & bad_articles):
            reasons_for_drop.append(f"article:{art}")
        for num in sorted(sent_numbers & bad_numbers):
            if f"article:{num}" not in reasons_for_drop:
                reasons_for_drop.append(f"number:{num}")
        for law_norm, art_no in bad_citation_pairs:
            law_hit = bool(law_norm and law_norm in sent_norm)
            art_hit = bool(art_no and art_no in sent_articles)
            if (law_norm and art_no and law_hit and art_hit) or (
                not law_norm and art_hit
            ) or (law_norm and not art_no and law_hit):
                reasons_for_drop.append(
                    f"phantom:{law_norm}:{art_no}" if law_norm else f"phantom:{art_no}"
                )

        if reasons_for_drop:
            stripped_citations.extend(reasons_for_drop)
            continue
        kept_sentences.append(sentence)

    if not kept_sentences:
        return _abstain_spoken(
            stripped=stripped_citations,
            action="abstain",
            reasons=tuple(vr.reasons) + ("all_sentences_stripped",),
        )

    # Condense to at most max_sentences BEFORE spoken word expansion so
    # abbreviation dots (e.g. ق.م.) and decimals stay intact during counting.
    condensed = limit_sentences(" ".join(kept_sentences), max_sentences)
    sentence_count = _count_spoken_sentences(condensed)

    # Convert Persian/Arabic-Indic digits to ASCII so persian_spoken_normaliser
    # expands all three digit scripts uniformly into spoken Persian words.
    spoken = normalize_persian_speech(to_latin_digits(condensed))
    if not spoken:
        return _abstain_spoken(
            stripped=stripped_citations,
            action="abstain",
            reasons=("empty_spoken_output",),
        )

    return FormattedSpokenAnswer(
        text=spoken,
        verified=(vr.passed and not stripped_citations),
        abstained=False,
        sentence_count=sentence_count,
        stripped_citations=tuple(stripped_citations),
        verification_action=vr.action,
        verification_reasons=tuple(vr.reasons),
    )


def split_spoken_clauses(
    text: str,
    *,
    min_clause_words: int = 6,
    max_clause_chars: int = 150,
) -> List[str]:
    """Split text into TTS-ready streaming Persian clauses."""
    flusher = StreamingClauseFlusher(
        min_clause_words=min_clause_words,
        max_clause_chars=max_clause_chars,
    )
    clauses = flusher.push(to_latin_digits(text))
    clauses.extend(flusher.flush())
    return clauses


# ---------------------------------------------------------------------------
# Async turn manager & TTFT controller
# ---------------------------------------------------------------------------

SttCallable = Callable[[str], Awaitable[str]]
LlmCallable = Callable[[str, str], Any]  # (prompt_scrubbed, model_id) -> str | Awaitable[str] | AsyncIterator[str]
TtsStreamCallable = Callable[[str], AsyncIterator[bytes]]
BargeInHook = Callable[[int, str], Optional[Awaitable[None]]]


async def _cancel_task(task: Optional[asyncio.Task[Any]]) -> None:
    if task is None or task.done():
        return
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    except Exception:  # pragma: no cover - cancellation cleanup only
        pass


class LiveKitSipTurnManager:
    """Deterministic call-session controller for GPL-free ``livekit-sip`` voice."""

    def __init__(
        self,
        *,
        tenant_id: str,
        call_id: str,
        budget: Optional[TurnBudget] = None,
        model_config: Optional[ModelRoleConfig] = None,
        clock: Callable[[], float] = time.monotonic,
        on_barge_in_hook: Optional[BargeInHook] = None,
    ) -> None:
        if not tenant_id or not str(tenant_id).strip():
            raise ValueError("tenant_id is required and must be non-empty")
        if not call_id or not str(call_id).strip():
            raise ValueError("call_id is required and must be non-empty")

        self.tenant_id = str(tenant_id).strip()
        self.call_id = str(call_id).strip()
        self.budget = budget or TurnBudget()
        self.model_config = model_config or ModelRoleConfig()
        self._clock = clock
        self._on_barge_in_hook = on_barge_in_hook

        # Validate the stack policy on instantiation (fast, pure metadata check).
        validate_stack_manifest(SIP_STACK_MANIFEST)

        # Resolve model lists exclusively from config/models.yaml via model_registry.
        self.models = resolve_voice_models(self.model_config)

        self.state: CallState = CallState.DISCLAIMER_PENDING
        self.disclaimer_acknowledged: bool = False
        self.disclaimer_ack_at: Optional[float] = None
        self.barge_in_count: int = 0
        self._turn_seq: int = 0
        self._active_turn_id: int = 0
        self._active_cancel_event: Optional[asyncio.Event] = None
        self._active_tasks: List[asyncio.Task[Any]] = []
        self._state_lock = asyncio.Lock()

    def start_call(self) -> TurnResult:
        """Initialize call in ``DISCLAIMER_PENDING`` and return spoken disclaimer."""
        self.state = CallState.DISCLAIMER_PENDING
        self.disclaimer_acknowledged = False
        self.disclaimer_ack_at = None
        return TurnResult(
            turn_id=0,
            status=TurnStatus.DISCLAIMER_REQUIRED,
            state=self.state,
            spoken_text=LEGAL_DISCLAIMER_TEXT_FA,
            blocked_reason="disclaimer_not_acknowledged",
        )

    def acknowledge_disclaimer(
        self,
        utterance: Optional[str] = None,
        *,
        dtmf_digit: Optional[str] = None,
    ) -> TurnResult:
        """Gate transition from ``DISCLAIMER_PENDING`` to ``LISTENING``."""
        if self.state == CallState.ENDED:
            return TurnResult(
                turn_id=self._turn_seq,
                status=TurnStatus.CANCELLED,
                state=self.state,
                spoken_text="",
                blocked_reason="call_ended",
            )
        accepted = is_disclaimer_dtmf_affirmative(dtmf_digit) or is_disclaimer_affirmative(
            utterance
        )
        if accepted:
            self.disclaimer_acknowledged = True
            self.disclaimer_ack_at = self._clock()
            self.state = CallState.LISTENING
            return TurnResult(
                turn_id=0,
                status=TurnStatus.DISCLAIMER_ACKNOWLEDGED,
                state=self.state,
                spoken_text="",
            )
        self.disclaimer_acknowledged = False
        self.state = CallState.DISCLAIMER_PENDING
        return TurnResult(
            turn_id=0,
            status=TurnStatus.DISCLAIMER_DECLINED,
            state=self.state,
            spoken_text=LEGAL_DISCLAIMER_DECLINED_FA,
            blocked_reason="disclaimer_not_acknowledged",
        )

    async def on_barge_in(self, reason: str = "caller_speech") -> Dict[str, Any]:
        """Immediately cancel in-flight STT/LLM/TTS tasks for the active turn."""
        async with self._state_lock:
            cancelled_turn_id = self._active_turn_id
            prev_state = self.state
            cancel_event = self._active_cancel_event
            tasks_to_cancel = list(self._active_tasks)
            self._active_tasks.clear()

            if cancel_event is not None:
                cancel_event.set()

            if prev_state in (
                CallState.TRANSCRIBING,
                CallState.THINKING,
                CallState.SPEAKING,
            ):
                self.barge_in_count += 1
                self.state = CallState.INTERRUPTED

        for task in tasks_to_cancel:
            await _cancel_task(task)

        if self._on_barge_in_hook is not None:
            hook_res = self._on_barge_in_hook(cancelled_turn_id, reason)
            if inspect.isawaitable(hook_res):
                await hook_res

        async with self._state_lock:
            if self.state == CallState.INTERRUPTED:
                self.state = CallState.LISTENING

        event = {
            "event": "barge_in_cancelled",
            "call_id": self.call_id,
            "turn_id": cancelled_turn_id,
            "previous_state": prev_state.value,
            "cancelled_tasks": len(tasks_to_cancel),
            "reason": reason,
        }
        logger.info("voice_barge_in call_id=%s turn_id=%d tasks=%d", self.call_id, cancelled_turn_id, len(tasks_to_cancel))
        return event

    async def end_call(self) -> None:
        """Cancel any active work and close the session cleanly."""
        async with self._state_lock:
            cancel_event = self._active_cancel_event
            tasks_to_cancel = list(self._active_tasks)
            self._active_tasks.clear()
            if cancel_event is not None:
                cancel_event.set()
            self.state = CallState.ENDED
        for task in tasks_to_cancel:
            await _cancel_task(task)

    def _register_task(self, task: asyncio.Task[Any]) -> None:
        self._active_tasks.append(task)

    def _unregister_task(self, task: asyncio.Task[Any]) -> None:
        try:
            self._active_tasks.remove(task)
        except ValueError:
            pass

    def _remaining_ms(self, deadline_monotonic: float) -> float:
        return (deadline_monotonic - self._clock()) * 1000.0

    async def run_speculative_stt(
        self,
        primary_stt: SttCallable,
        hedge_stt: Optional[SttCallable],
        *,
        deadline_monotonic: float,
        cancel_event: asyncio.Event,
    ) -> Tuple[str, float, bool, bool]:
        """Race primary STT against a delayed speculative hedge STT.

        Returns ``(transcript, stt_ms, hedge_launched, hedge_won)``.
        Cancels the losing sibling immediately when the first non-empty
        transcript wins.
        """
        t0 = self._clock()
        if not self.models.stt_primary_models:
            return "", 0.0, False, False

        primary_model = self.models.stt_primary_models[0]
        primary_task: asyncio.Task[str] = asyncio.create_task(primary_stt(primary_model))
        self._register_task(primary_task)
        hedge_task: Optional[asyncio.Task[str]] = None
        hedge_launched = False
        hedge_won = False

        try:
            hedge_wait_s = min(
                self.budget.stt_hedge_delay_ms / 1000.0,
                max(self._remaining_ms(deadline_monotonic) / 1000.0, 0.0),
            )
            if hedge_wait_s > 0 and not cancel_event.is_set():
                done, _ = await asyncio.wait(
                    {primary_task},
                    timeout=hedge_wait_s,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if primary_task in done:
                    try:
                        text = (primary_task.result() or "").strip()
                    except Exception:
                        text = ""
                    if text:
                        return text, (self._clock() - t0) * 1000.0, False, False

            if cancel_event.is_set():
                return "", (self._clock() - t0) * 1000.0, False, False

            remaining_s = max(self._remaining_ms(deadline_monotonic) / 1000.0, 0.0)
            if remaining_s <= 0:
                return "", (self._clock() - t0) * 1000.0, False, False

            if hedge_stt is not None and self.models.stt_hedge_models:
                hedge_model = self.models.stt_hedge_models[0]
                hedge_task = asyncio.create_task(hedge_stt(hedge_model))
                self._register_task(hedge_task)
                hedge_launched = True

            pending: set[asyncio.Task[str]] = set()
            if not primary_task.done():
                pending.add(primary_task)
            if hedge_task is not None and not hedge_task.done():
                pending.add(hedge_task)

            # Check if primary finished with empty/error right before hedge launched.
            if not pending and hedge_task is None:
                return "", (self._clock() - t0) * 1000.0, hedge_launched, False

            while pending and not cancel_event.is_set():
                timeout_s = max(self._remaining_ms(deadline_monotonic) / 1000.0, 0.0)
                if timeout_s <= 0:
                    break
                done, pending = await asyncio.wait(
                    pending,
                    timeout=timeout_s,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if not done:
                    break
                for finished in done:
                    try:
                        candidate = (finished.result() or "").strip()
                    except asyncio.CancelledError:
                        candidate = ""
                    except Exception:
                        candidate = ""
                    if candidate:
                        hedge_won = finished is hedge_task
                        return (
                            candidate,
                            (self._clock() - t0) * 1000.0,
                            hedge_launched,
                            hedge_won,
                        )
            return "", (self._clock() - t0) * 1000.0, hedge_launched, False
        finally:
            await _cancel_task(primary_task)
            self._unregister_task(primary_task)
            if hedge_task is not None:
                await _cancel_task(hedge_task)
                self._unregister_task(hedge_task)

    async def _invoke_llm_collect(
        self,
        llm_fn: LlmCallable,
        prompt_scrubbed: str,
        model_id: str,
        on_first_token: Callable[[], None],
    ) -> str:
        result = llm_fn(prompt_scrubbed, model_id)
        if hasattr(result, "__aiter__"):
            parts: List[str] = []
            first_seen = False
            async for chunk in result:
                if chunk:
                    if not first_seen:
                        first_seen = True
                        on_first_token()
                    parts.append(str(chunk))
            return "".join(parts).strip()
        if inspect.isawaitable(result):
            text = await result
            if text:
                on_first_token()
            return str(text or "").strip()
        text = str(result or "").strip()
        if text:
            on_first_token()
        return text

    async def run_llm_with_ttft_budget(
        self,
        prompt_scrubbed: str,
        *,
        primary_llm: LlmCallable,
        fast_llm: Optional[LlmCallable],
        deadline_monotonic: float,
        cancel_event: asyncio.Event,
    ) -> Tuple[str, float, bool, str, str, bool]:
        """Execute primary model role and fall back to fast role on TTFT threshold.

        Returns ``(text, llm_ttft_ms, fallback_triggered, selected_role,
        selected_model, budget_exceeded)``.
        """
        t0 = self._clock()
        first_token_at: Optional[float] = None

        def _mark_first() -> None:
            nonlocal first_token_at
            if first_token_at is None:
                first_token_at = self._clock()

        def _elapsed_ttft() -> float:
            end = first_token_at if first_token_at is not None else self._clock()
            return (end - t0) * 1000.0

        remaining_ms = self._remaining_ms(deadline_monotonic)
        if remaining_ms <= 0 or cancel_event.is_set():
            return "", 0.0, False, "", "", True

        fallback_triggered = False

        # 1. Attempt primary role if available under current data policy.
        if self.models.primary_llm_models:
            primary_model = self.models.primary_llm_models[0]
            primary_timeout_s = min(
                self.budget.llm_fallback_threshold_ms / 1000.0,
                max(remaining_ms / 1000.0, 0.0),
            )
            task = asyncio.create_task(
                self._invoke_llm_collect(
                    primary_llm, prompt_scrubbed, primary_model, _mark_first
                )
            )
            self._register_task(task)
            try:
                text = await asyncio.wait_for(task, timeout=primary_timeout_s)
                if text:
                    return (
                        text,
                        _elapsed_ttft(),
                        False,
                        self.model_config.primary_role,
                        primary_model,
                        False,
                    )
                fallback_triggered = True
            except asyncio.TimeoutError:
                await _cancel_task(task)
                fallback_triggered = True
            except asyncio.CancelledError:
                return "", _elapsed_ttft(), False, self.model_config.primary_role, primary_model, False
            except Exception as exc:
                logger.warning("primary_llm_failed role=%s err=%s", self.model_config.primary_role, type(exc).__name__)
                fallback_triggered = True
            finally:
                self._unregister_task(task)
        else:
            fallback_triggered = True

        if cancel_event.is_set():
            return "", _elapsed_ttft(), fallback_triggered, "", "", False

        # 2. Fall back to fast role if configured and budget remains.
        if fast_llm is None or not self.models.fast_llm_models:
            return "", _elapsed_ttft(), fallback_triggered, "", "", True

        fast_remaining_ms = self._remaining_ms(deadline_monotonic)
        if fast_remaining_ms <= 0:
            return "", _elapsed_ttft(), True, "", "", True

        fast_model = self.models.fast_llm_models[0]
        fast_timeout_s = max(fast_remaining_ms, 1.0) / 1000.0

        fast_task = asyncio.create_task(
            self._invoke_llm_collect(
                fast_llm, prompt_scrubbed, fast_model, _mark_first
            )
        )
        self._register_task(fast_task)
        try:
            text = await asyncio.wait_for(fast_task, timeout=fast_timeout_s)
            if text:
                exceeded = self._clock() > deadline_monotonic
                return (
                    text,
                    _elapsed_ttft(),
                    True,
                    self.model_config.fast_role,
                    fast_model,
                    exceeded,
                )
            return "", _elapsed_ttft(), True, self.model_config.fast_role, fast_model, True
        except asyncio.TimeoutError:
            await _cancel_task(fast_task)
            return "", _elapsed_ttft(), True, self.model_config.fast_role, fast_model, True
        except asyncio.CancelledError:
            return "", _elapsed_ttft(), True, self.model_config.fast_role, fast_model, False
        except Exception as exc:
            logger.warning("fast_llm_failed role=%s err=%s", self.model_config.fast_role, type(exc).__name__)
            return "", _elapsed_ttft(), True, self.model_config.fast_role, fast_model, True
        finally:
            self._unregister_task(fast_task)

    async def _stream_tts_collect(
        self,
        spoken_text: str,
        tts_fn: TtsStreamCallable,
        cancel_event: asyncio.Event,
    ) -> List[bytes]:
        chunks: List[bytes] = []
        if not spoken_text or cancel_event.is_set():
            return chunks
        # Scrub PII again right before any external TTS synthesis (defense in depth).
        safe_text, _, tts_counts = scrub_pii_with_counts(
            spoken_text, context="voice_sip_tts"
        )
        if any(tts_counts.values()):
            logger.info("tts_pii_scrub counts=%s", {k: v for k, v in tts_counts.items() if v})
        async for chunk in tts_fn(safe_text):
            if cancel_event.is_set():
                break
            if chunk:
                chunks.append(chunk)
        return chunks

    async def handle_user_turn(
        self,
        *,
        primary_stt: SttCallable,
        primary_llm: LlmCallable,
        retrieved_chunks: Sequence[Dict[str, Any]],
        hedge_stt: Optional[SttCallable] = None,
        fast_llm: Optional[LlmCallable] = None,
        tts_fn: Optional[TtsStreamCallable] = None,
        cited_items: Optional[Sequence[Dict[str, Any]]] = None,
        as_of_date: Optional[str] = None,
        max_sentences: int = PHONE_MAX_SENTENCES,
        require_authoritative: bool = True,
    ) -> TurnResult:
        """Run one gated, TTFT-budgeted Persian legal voice turn."""
        if not self.disclaimer_acknowledged:
            self.state = CallState.DISCLAIMER_PENDING
            return TurnResult(
                turn_id=self._turn_seq,
                status=TurnStatus.DISCLAIMER_REQUIRED,
                state=self.state,
                spoken_text=LEGAL_DISCLAIMER_TEXT_FA,
                blocked_reason="disclaimer_not_acknowledged",
            )

        if self.state == CallState.ENDED:
            return TurnResult(
                turn_id=self._turn_seq,
                status=TurnStatus.CANCELLED,
                state=self.state,
                spoken_text="",
                blocked_reason="call_ended",
            )

        async with self._state_lock:
            self._turn_seq += 1
            turn_id = self._turn_seq
            self._active_turn_id = turn_id
            cancel_event = asyncio.Event()
            self._active_cancel_event = cancel_event
            self._active_tasks.clear()
            self.state = CallState.TRANSCRIBING

        turn_start = self._clock()
        deadline = turn_start + (self.budget.ttft_budget_ms / 1000.0)
        telemetry = TTFTTelemetry(turn_id=turn_id, budget_ms=self.budget.ttft_budget_ms)

        try:
            # 1. Speculative STT-hedge within the overall TTFT budget.
            raw_transcript, stt_ms, hedge_launched, hedge_won = (
                await self.run_speculative_stt(
                    primary_stt,
                    hedge_stt,
                    deadline_monotonic=deadline,
                    cancel_event=cancel_event,
                )
            )
            telemetry.stt_ms = stt_ms
            telemetry.hedged_stt_launched = hedge_launched
            telemetry.hedged_stt_won = hedge_won

            if cancel_event.is_set() or self._active_turn_id != turn_id:
                telemetry.barge_in_cancelled = True
                telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                return TurnResult(
                    turn_id=turn_id,
                    status=TurnStatus.CANCELLED,
                    state=self.state,
                    spoken_text="",
                    telemetry=telemetry,
                    blocked_reason="barge_in",
                )

            if not raw_transcript:
                telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                async with self._state_lock:
                    if self._active_turn_id == turn_id and self.state != CallState.ENDED:
                        self.state = CallState.LISTENING
                return TurnResult(
                    turn_id=turn_id,
                    status=TurnStatus.STT_FAILED,
                    state=self.state,
                    spoken_text=normalize_persian_speech(to_latin_digits(PHONE_ABSTAIN_FALLBACK)),
                    telemetry=telemetry,
                    blocked_reason="empty_or_failed_stt",
                )

            # 2. Scrub PII before sending caller speech to any external LLM.
            scrubbed, _, pii_counts = scrub_pii_with_counts(
                raw_transcript, context="voice_sip_stt"
            )
            telemetry.pii_redaction_counts = {k: v for k, v in pii_counts.items() if v > 0}

            async with self._state_lock:
                if self._active_turn_id != turn_id or cancel_event.is_set():
                    telemetry.barge_in_cancelled = True
                    telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                    return TurnResult(
                        turn_id=turn_id,
                        status=TurnStatus.CANCELLED,
                        state=self.state,
                        spoken_text="",
                        transcript_scrubbed=scrubbed,
                        telemetry=telemetry,
                        blocked_reason="barge_in",
                    )
                self.state = CallState.THINKING

            # 3. Primary -> fast LLM role fallback tracked against TTFT budget.
            llm_text, llm_ttft_ms, fallback_used, sel_role, sel_model, exceeded = (
                await self.run_llm_with_ttft_budget(
                    scrubbed,
                    primary_llm=primary_llm,
                    fast_llm=fast_llm,
                    deadline_monotonic=deadline,
                    cancel_event=cancel_event,
                )
            )
            telemetry.llm_ttft_ms = llm_ttft_ms
            telemetry.llm_fallback_triggered = fallback_used
            telemetry.selected_role = sel_role
            telemetry.selected_model = sel_model
            telemetry.budget_exceeded = exceeded

            if cancel_event.is_set() or self._active_turn_id != turn_id:
                telemetry.barge_in_cancelled = True
                telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                return TurnResult(
                    turn_id=turn_id,
                    status=TurnStatus.CANCELLED,
                    state=self.state,
                    spoken_text="",
                    transcript_scrubbed=scrubbed,
                    telemetry=telemetry,
                    blocked_reason="barge_in",
                )

            if not llm_text:
                formatted = _abstain_spoken(
                    stripped=(),
                    action="abstain",
                    reasons=("llm_budget_exceeded_or_failed",),
                )
                status = TurnStatus.BUDGET_EXCEEDED if exceeded else TurnStatus.ABSTAINED
            else:
                # 4. Citation verification + spoken Persian 3-sentence formatting.
                formatted = format_spoken_legal_answer(
                    llm_text,
                    retrieved_chunks,
                    cited_items=cited_items,
                    as_of_date=as_of_date,
                    max_sentences=max_sentences,
                    require_authoritative=require_authoritative,
                )
                status = TurnStatus.ABSTAINED if formatted.abstained else TurnStatus.OK

            # 5. Stream TTS with immediate barge-in cancellation.
            audio_chunks: List[bytes] = []
            if tts_fn is not None and formatted.text and not cancel_event.is_set():
                async with self._state_lock:
                    if self._active_turn_id != turn_id or cancel_event.is_set():
                        telemetry.barge_in_cancelled = True
                        telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                        return TurnResult(
                            turn_id=turn_id,
                            status=TurnStatus.CANCELLED,
                            state=self.state,
                            spoken_text="",
                            transcript_scrubbed=scrubbed,
                            formatted_answer=formatted,
                            telemetry=telemetry,
                            blocked_reason="barge_in",
                        )
                    self.state = CallState.SPEAKING

                tts_task = asyncio.create_task(
                    self._stream_tts_collect(formatted.text, tts_fn, cancel_event)
                )
                self._register_task(tts_task)
                try:
                    audio_chunks = await tts_task
                except asyncio.CancelledError:
                    telemetry.barge_in_cancelled = True
                    telemetry.total_ms = (self._clock() - turn_start) * 1000.0
                    return TurnResult(
                        turn_id=turn_id,
                        status=TurnStatus.CANCELLED,
                        state=self.state,
                        spoken_text="",
                        transcript_scrubbed=scrubbed,
                        formatted_answer=formatted,
                        telemetry=telemetry,
                        blocked_reason="barge_in",
                    )
                finally:
                    self._unregister_task(tts_task)

            telemetry.total_ms = (self._clock() - turn_start) * 1000.0

            if cancel_event.is_set() or self._active_turn_id != turn_id:
                telemetry.barge_in_cancelled = True
                return TurnResult(
                    turn_id=turn_id,
                    status=TurnStatus.CANCELLED,
                    state=self.state,
                    spoken_text="",
                    transcript_scrubbed=scrubbed,
                    formatted_answer=formatted,
                    telemetry=telemetry,
                    blocked_reason="barge_in",
                )

            async with self._state_lock:
                if self._active_turn_id == turn_id and self.state != CallState.ENDED:
                    self.state = CallState.LISTENING

            return TurnResult(
                turn_id=turn_id,
                status=status,
                state=self.state,
                spoken_text=formatted.text,
                transcript_scrubbed=scrubbed,
                formatted_answer=formatted,
                telemetry=telemetry,
                audio_chunks=audio_chunks,
            )
        except asyncio.CancelledError:
            telemetry.barge_in_cancelled = True
            telemetry.total_ms = (self._clock() - turn_start) * 1000.0
            return TurnResult(
                turn_id=turn_id,
                status=TurnStatus.CANCELLED,
                state=self.state,
                spoken_text="",
                telemetry=telemetry,
                blocked_reason="barge_in",
            )
