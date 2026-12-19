"""Offline unit tests for GPL-free livekit-sip Persian legal voice turn manager (R43).

Zero import-time side effects (Lesson 33): modules under test are imported
inside fixtures/helpers only. Zero network calls, zero hardcoded real model IDs,
zero GPL/LGPL dependencies.
"""

from __future__ import annotations

import asyncio
import importlib
import pathlib
from typing import Any, AsyncIterator

import pytest


@pytest.fixture
def mod() -> Any:
    return importlib.import_module(
        "output_apps.generated_modules.smartjudge.voice.gpl_free_sip_turn_manager"
    )


def _write_temp_registry(tmp_path: pathlib.Path) -> pathlib.Path:
    cfg = tmp_path / "models.yaml"
    cfg.write_text(
        """
schema_version: 1
roles:
  primary_voice:
    data_policy: standard
    models:
      - id: synth/primary-voice-model
  fast_voice:
    data_policy: standard
    models:
      - id: synth/fast-voice-model
  free_voice:
    data_policy: non_sensitive_only
    models:
      - id: synth/free-voice-model:free
        public_code_only: true
  stt_primary_voice:
    data_policy: standard
    models:
      - id: synth/stt-primary
  stt_hedge_voice:
    data_policy: standard
    models:
      - id: synth/stt-hedge
  tts_voice:
    data_policy: standard
    models:
      - id: synth/tts-persian
""".lstrip(),
        encoding="utf-8",
    )
    return cfg


def _valid_chunk() -> dict[str, Any]:
    return {
        "law_name": "قانون آیین دادرسی مدنی",
        "title": "ماده 336 قانون آیین دادرسی مدنی",
        "article_no": "336",
        "summary": "مهلت تجدیدنظر بیست روز از تاریخ ابلاغ رأی است.",
        "text": "ماده 336: مهلت درخواست تجدیدنظر برای اشخاص مقیم داخل 20 روز از تاریخ ابلاغ است.",
        "is_active": True,
        "status": "active",
        "source_tier": "official",
        "category": "LAW",
    }


def _repealed_chunk() -> dict[str, Any]:
    return {
        "law_name": "قانون آزمایشی منسوخ",
        "title": "ماده 45 قانون آزمایشی منسوخ",
        "article_no": "45",
        "summary": "این ماده نسخ شده است.",
        "text": "ماده 45: این حکم قبلاً برقرار بود و اکنون منسوخ است.",
        "is_active": False,
        "status": "repealed",
        "source_tier": "official",
        "category": "LAW",
    }


def test_stack_manifest_accepts_permissive_and_rejects_copyleft(mod: Any) -> None:
    names = mod.validate_stack_manifest(mod.SIP_STACK_MANIFEST)
    assert "livekit-server" in names
    assert "livekit-sip" in names

    with pytest.raises(ValueError, match="must not be empty"):
        mod.validate_stack_manifest([])

    for bad_name in ("asterisk", "kamailio", "opensips", "drachtio/sofia-sip", "redis-8"):
        with pytest.raises(ValueError, match="forbidden"):
            mod.validate_stack_manifest([{"name": bad_name, "licence": "Apache-2.0"}])

    for bad_lic in ("GPL-2.0", "GPL-3.0", "LGPL-2.1", "AGPL-3.0", "SSPL", ""):
        with pytest.raises(ValueError, match="disallowed licence"):
            mod.validate_stack_manifest([{"name": "custom-sip", "licence": bad_lic}])


def test_session_requires_tenant_id_and_call_id(mod: Any, tmp_path: pathlib.Path) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    with pytest.raises(ValueError, match="tenant_id"):
        mod.LiveKitSipTurnManager(tenant_id="  ", call_id="c-1", model_config=mc)
    with pytest.raises(ValueError, match="call_id"):
        mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="", model_config=mc)


def test_budget_validation_fails_closed(mod: Any) -> None:
    with pytest.raises(ValueError, match="ttft_budget_ms"):
        mod.TurnBudget(ttft_budget_ms=0)
    with pytest.raises(ValueError, match="stt_hedge_delay_ms"):
        mod.TurnBudget(ttft_budget_ms=1000, stt_hedge_delay_ms=1000)
    with pytest.raises(ValueError, match="llm_fallback_threshold_ms"):
        mod.TurnBudget(ttft_budget_ms=1000, llm_fallback_threshold_ms=1200)


def test_model_resolution_uses_registry_and_blocks_free_for_sensitive(
    mod: Any, tmp_path: pathlib.Path
) -> None:
    cfg_path = _write_temp_registry(tmp_path)

    strict_cfg = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="free_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        sensitive=True,
        registry_path=cfg_path,
    )
    strict_models = mod.resolve_voice_models(strict_cfg)
    assert strict_models.primary_llm_models == ("synth/primary-voice-model",)
    assert strict_models.fast_llm_models == ()

    non_sensitive_cfg = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="free_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        sensitive=False,
        registry_path=cfg_path,
    )
    ns_models = mod.resolve_voice_models(non_sensitive_cfg)
    assert ns_models.fast_llm_models == ("synth/free-voice-model:free",)


def test_repo_models_yaml_resolves_default_roles(mod: Any) -> None:
    # Verifies default roles exist in the real checked-in config/models.yaml.
    resolved = mod.resolve_voice_models(mod.ModelRoleConfig())
    assert len(resolved.primary_llm_models) >= 1
    assert len(resolved.fast_llm_models) >= 1
    assert len(resolved.stt_primary_models) >= 1
    assert len(resolved.stt_hedge_models) >= 1
    assert len(resolved.tts_models) >= 1


def test_disclaimer_gate_blocks_qa_until_explicit_consent(
    mod: Any, tmp_path: pathlib.Path
) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="call-1", model_config=mc)
    start = mgr.start_call()
    assert start.status == mod.TurnStatus.DISCLAIMER_REQUIRED
    assert start.state == mod.CallState.DISCLAIMER_PENDING
    assert "اطلاعات عمومی حقوقی" in start.spoken_text

    calls = {"stt": 0, "llm": 0}

    async def fake_stt(model: str) -> str:
        calls["stt"] += 1
        return "مهلت تجدیدنظر چقدر است؟"

    async def fake_llm(prompt: str, model: str) -> str:
        calls["llm"] += 1
        return "مهلت بیست روز است."

    blocked = asyncio.run(
        mgr.handle_user_turn(
            primary_stt=fake_stt,
            primary_llm=fake_llm,
            retrieved_chunks=[_valid_chunk()],
        )
    )
    assert blocked.status == mod.TurnStatus.DISCLAIMER_REQUIRED
    assert blocked.blocked_reason == "disclaimer_not_acknowledged"
    assert calls == {"stt": 0, "llm": 0}

    # Ambiguous and negative utterances fail closed.
    for rejected in ("", "نمیدونم", "نه", "موافق نیستم", "بله اما موافق نیستم", "تأیید نمی‌کنم"):
        res = mgr.acknowledge_disclaimer(rejected)
        assert res.status == mod.TurnStatus.DISCLAIMER_DECLINED
        assert mgr.disclaimer_acknowledged is False

    # Wrong DTMF fails closed.
    assert mgr.acknowledge_disclaimer(dtmf_digit="2").status == mod.TurnStatus.DISCLAIMER_DECLINED
    assert mgr.disclaimer_acknowledged is False

    # Explicit Persian affirmative unlocks Q&A.
    ok = mgr.acknowledge_disclaimer("بله، موافقم")
    assert ok.status == mod.TurnStatus.DISCLAIMER_ACKNOWLEDGED
    assert mgr.disclaimer_acknowledged is True
    assert mgr.state == mod.CallState.LISTENING


def test_disclaimer_dtmf_persian_digit_one_accepted(mod: Any, tmp_path: pathlib.Path) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="call-dtmf", model_config=mc)
    mgr.start_call()
    assert mgr.acknowledge_disclaimer(dtmf_digit="۱").status == mod.TurnStatus.DISCLAIMER_ACKNOWLEDGED
    assert mgr.disclaimer_acknowledged is True


def test_speculative_stt_fast_primary_skips_hedge(mod: Any, tmp_path: pathlib.Path) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    budget = mod.TurnBudget(
        ttft_budget_ms=1000.0,
        stt_hedge_delay_ms=200.0,
        llm_fallback_threshold_ms=600.0,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="c-stt-fast", budget=budget, model_config=mc)
    mgr.acknowledge_disclaimer("بله")

    hedge_called = False

    async def fast_primary(model: str) -> str:
        assert model == "synth/stt-primary"
        await asyncio.sleep(0.01)
        return "مهلت تجدیدنظر"

    async def slow_hedge(model: str) -> str:
        nonlocal hedge_called
        hedge_called = True
        return "should not run"

    async def ok_llm(prompt: str, model: str) -> str:
        return "بر اساس ماده 336 قانون آیین دادرسی مدنی مهلت تجدیدنظر 20 روز است."

    res = asyncio.run(
        mgr.handle_user_turn(
            primary_stt=fast_primary,
            hedge_stt=slow_hedge,
            primary_llm=ok_llm,
            retrieved_chunks=[_valid_chunk()],
        )
    )
    assert res.status == mod.TurnStatus.OK
    assert hedge_called is False
    assert res.telemetry is not None
    assert res.telemetry.hedged_stt_launched is False
    assert res.telemetry.hedged_stt_won is False


def test_speculative_stt_hedge_wins_and_cancels_slow_primary(
    mod: Any, tmp_path: pathlib.Path
) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    budget = mod.TurnBudget(
        ttft_budget_ms=1000.0,
        stt_hedge_delay_ms=50.0,
        llm_fallback_threshold_ms=600.0,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="c-stt-hedge", budget=budget, model_config=mc)
    mgr.acknowledge_disclaimer("موافقم")

    primary_cancelled = False

    async def slow_primary(model: str) -> str:
        nonlocal primary_cancelled
        try:
            await asyncio.sleep(5.0)
            return "too late"
        except asyncio.CancelledError:
            primary_cancelled = True
            raise

    async def fast_hedge(model: str) -> str:
        assert model == "synth/stt-hedge"
        await asyncio.sleep(0.01)
        return "مهلت اعتراض چقدر است؟"

    async def ok_llm(prompt: str, model: str) -> str:
        return "طبق ماده 336 مهلت تجدیدنظر 20 روز است."

    res = asyncio.run(
        mgr.handle_user_turn(
            primary_stt=slow_primary,
            hedge_stt=fast_hedge,
            primary_llm=ok_llm,
            retrieved_chunks=[_valid_chunk()],
        )
    )
    assert res.status == mod.TurnStatus.OK
    assert primary_cancelled is True
    assert res.telemetry is not None
    assert res.telemetry.hedged_stt_launched is True
    assert res.telemetry.hedged_stt_won is True


def test_ttft_fallback_to_fast_role_when_primary_exceeds_threshold(
    mod: Any, tmp_path: pathlib.Path
) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    budget = mod.TurnBudget(
        ttft_budget_ms=1000.0,
        stt_hedge_delay_ms=100.0,
        llm_fallback_threshold_ms=80.0,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="c-fallback", budget=budget, model_config=mc)
    mgr.acknowledge_disclaimer("بله")

    primary_cancelled = False
    seen_fast_model: list[str] = []

    async def quick_stt(model: str) -> str:
        return "سؤال درباره ماده 336"

    async def slow_primary_llm(prompt: str, model: str) -> str:
        nonlocal primary_cancelled
        try:
            await asyncio.sleep(2.0)
            return "slow"
        except asyncio.CancelledError:
            primary_cancelled = True
            raise

    async def fast_stream_llm(prompt: str, model: str) -> AsyncIterator[str]:
        seen_fast_model.append(model)
        yield "طبق ماده 336 "
        await asyncio.sleep(0.01)
        yield "مهلت تجدیدنظر 20 روز است."

    res = asyncio.run(
        mgr.handle_user_turn(
            primary_stt=quick_stt,
            primary_llm=slow_primary_llm,
            fast_llm=fast_stream_llm,
            retrieved_chunks=[_valid_chunk()],
        )
    )
    assert res.status == mod.TurnStatus.OK
    assert primary_cancelled is True
    assert seen_fast_model == ["synth/fast-voice-model"]
    assert res.telemetry is not None
    assert res.telemetry.llm_fallback_triggered is True
    assert res.telemetry.selected_role == "fast_voice"
    assert res.telemetry.selected_model == "synth/fast-voice-model"
    assert res.telemetry.total_ms < budget.ttft_budget_ms


def test_pii_scrubbed_before_llm_call(mod: Any, tmp_path: pathlib.Path) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="c-pii", model_config=mc)
    mgr.acknowledge_disclaimer("بله")

    seen_prompts: list[str] = []

    async def stt_with_phone(model: str) -> str:
        return "شماره من 09123456789 است و درباره ماده 336 سؤال دارم."

    async def capture_llm(prompt: str, model: str) -> str:
        seen_prompts.append(prompt)
        return "بر اساس ماده 336 مهلت تجدیدنظر 20 روز است."

    res = asyncio.run(
        mgr.handle_user_turn(
            primary_stt=stt_with_phone,
            primary_llm=capture_llm,
            retrieved_chunks=[_valid_chunk()],
        )
    )
    assert res.status == mod.TurnStatus.OK
    assert len(seen_prompts) == 1
    assert "09123456789" not in seen_prompts[0]
    assert res.telemetry is not None
    assert res.telemetry.pii_redaction_counts.get("mobile", 0) >= 1


def test_barge_in_cancels_inflight_tts_immediately(mod: Any, tmp_path: pathlib.Path) -> None:
    cfg_path = _write_temp_registry(tmp_path)
    mc = mod.ModelRoleConfig(
        primary_role="primary_voice",
        fast_role="fast_voice",
        stt_primary_role="stt_primary_voice",
        stt_hedge_role="stt_hedge_voice",
        tts_role="tts_voice",
        registry_path=cfg_path,
    )
    mgr = mod.LiveKitSipTurnManager(tenant_id="t-1", call_id="c-barge", model_config=mc)
    mgr.acknowledge_disclaimer("بله")

    hook_events: list[tuple[int, str]] = []
    mgr._on_barge_in_hook = lambda tid, reason: hook_events.append((tid, reason))

    tts_started = asyncio.Event()
    tts_yielded = 0

    async def quick_stt(model: str) -> str:
        return "سؤال درباره ماده 336"

    async def quick_llm(prompt: str, model: str) -> str:
        return "طبق ماده 336 مهلت تجدیدنظر 20 روز است."

    async def slow_tts(text: str) -> AsyncIterator[bytes]:
        nonlocal tts_yielded
        tts_started.set()
        for i in range(10):
            tts_yielded += 1
            yield f"chunk-{i}".encode("utf-8")
            await asyncio.sleep(0.2)

    async def scenario() -> Any:
        turn_task = asyncio.create_task(
            mgr.handle_user_turn(
                primary_stt=quick_stt,
                primary_llm=quick_llm,
                tts_fn=slow_tts,
                retrieved_chunks=[_valid_chunk()],
            )
        )
        await asyncio.wait_for(tts_started.wait(), timeout=1.0)
        barge_event = await mgr.on_barge_in("caller_voice_activity")
        turn_res = await turn_task
        return barge_event, turn_res

    barge_event, turn_res = asyncio.run(scenario())
    assert barge_event["event"] == "barge_in_cancelled"
    assert barge_event["previous_state"] == "speaking"
    assert barge_event["cancelled_tasks"] >= 1
    assert turn_res.status == mod.TurnStatus.CANCELLED
    assert turn_res.audio_chunks == []
    assert turn_res.telemetry is not None
    assert turn_res.telemetry.barge_in_cancelled is True
    assert mgr.barge_in_count == 1
    assert mgr.state == mod.CallState.LISTENING
    assert tts_yielded < 10
    assert len(hook_events) == 1


def test_spoken_formatter_condenses_3_sentences_and_expands_digits(mod: Any) -> None:
    answer = (
        "**پاسخ کوتاه:** طبق ماده ۳۳۶ ق.م. مهلت تجدیدنظر ۲۰ روز است. "
        "شروع این مهلت از تاریخ ابلاغ رأی است. "
        "این حکم در قانون آیین دادرسی مدنی آمده است. "
        "این جمله چهارم نباید خوانده شود."
    )
    chunk = _valid_chunk()
    chunk["text"] += " مهلت از تاریخ ابلاغ رأی."
    formatted = mod.format_spoken_legal_answer(answer, [chunk])
    assert formatted.abstained is False
    assert formatted.sentence_count == 3
    assert "*" not in formatted.text
    assert "سیصد و سی و شش" in formatted.text
    assert "بیست" in formatted.text
    assert "قانون مدنی" in formatted.text
    assert "جمله چهارم" not in formatted.text
    # No raw ASCII/Persian digits remain in TTS output.
    for ch in "0123456789۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩":
        assert ch not in formatted.text


def test_spoken_formatter_strips_unverified_citation_sentences(mod: Any) -> None:
    answer = (
        "طبق ماده 336 قانون آیین دادرسی مدنی مهلت تجدیدنظر 20 روز است. "
        "همچنین ماده 999 مهلت 15 روزه را مقرر کرده است."
    )
    formatted = mod.format_spoken_legal_answer(answer, [_valid_chunk()])
    assert formatted.abstained is False
    assert formatted.verified is False
    assert "article:999" in formatted.stripped_citations
    assert "نهصد و نود و نه" not in formatted.text
    assert "سیصد و سی و شش" in formatted.text


def test_spoken_formatter_handles_arabic_indic_digits_in_phantom_ref(mod: Any) -> None:
    answer = (
        "طبق ماده ٣٣٦ قانون آیین دادرسی مدنی مهلت تجدیدنظر ٢٠ روز است. "
        "بر اساس ماده ٩٩٩ حکم دیگری وجود دارد."
    )
    formatted = mod.format_spoken_legal_answer(answer, [_valid_chunk()])
    assert formatted.abstained is False
    assert "article:999" in formatted.stripped_citations
    assert "سیصد و سی و شش" in formatted.text
    assert "نهصد و نود و نه" not in formatted.text


def test_spoken_formatter_fails_closed_on_repealed_or_empty_chunks(mod: Any) -> None:
    abstain_empty = mod.format_spoken_legal_answer("طبق ماده 336 مهلت 20 روز است.", [])
    assert abstain_empty.abstained is True
    assert abstain_empty.verified is False
    assert "قابل‌اتکایی" in abstain_empty.text

    abstain_repealed = mod.format_spoken_legal_answer(
        "طبق ماده 45 قانون آزمایشی منسوخ عمل کنید.",
        [_valid_chunk(), _repealed_chunk()],
    )
    assert abstain_repealed.abstained is True
    assert abstain_repealed.verified is False
    assert "چهل و پنج" not in abstain_repealed.text
    assert "cited_repealed_law" in abstain_repealed.verification_reasons


def test_spoken_formatter_fails_closed_when_all_sentences_unverified(mod: Any) -> None:
    formatted = mod.format_spoken_legal_answer(
        "بر اساس ماده 888 مهلت 90 روز است.",
        [_valid_chunk()],
    )
    assert formatted.abstained is True
    assert formatted.verified is False
    assert "article:888" in formatted.stripped_citations
    assert "قابل‌اتکایی" in formatted.text
    assert "هشتصد و هشتاد و هشت" not in formatted.text


def test_spoken_formatter_rejects_invalid_max_sentences(mod: Any) -> None:
    with pytest.raises(ValueError, match="max_sentences"):
        mod.format_spoken_legal_answer("متن", [_valid_chunk()], max_sentences=4)
    with pytest.raises(ValueError, match="max_sentences"):
        mod.format_spoken_legal_answer("متن", [_valid_chunk()], max_sentences=0)


def test_split_spoken_clauses_expands_digits_and_persian(mod: Any) -> None:
    clauses = mod.split_spoken_clauses("طبق ماده ٣٣٦ قانون آیین دادرسی مدنی مهلت تجدیدنظر بیست روز است.")
    assert len(clauses) >= 1
    assert "سیصد و سی و شش" in " ".join(clauses)
