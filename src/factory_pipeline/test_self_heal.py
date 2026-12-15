from __future__ import annotations

from src.factory_pipeline.self_heal import SelfHealState, build_heal_prompt, build_structured_report
from src.factory_pipeline.task_caps import TaskCaps


def test_self_heal_allows_two_distinct_failures_and_stops_on_identical_strike():
    st = SelfHealState(max_heal_rounds=2, caps=TaskCaps(strike_limit=2, max_usd=1.0))
    ok1, _ = st.record_attempt(
        heal_round=0,
        provider="pool",
        model="pool/agent-strong-free",
        key_slot="KEYPOOL_MASTER_KEY",
        tokens_in=500,
        tokens_out=200,
        cost_usd=0.01,
        outcome="checks-failed",
        failure_output="AssertionError: expected 1 == 2",
    )
    assert ok1 is True

    ok2, reason = st.record_attempt(
        heal_round=1,
        provider="pool",
        model="pool/agent-strong-free",
        key_slot="KEYPOOL_MASTER_KEY",
        tokens_in=500,
        tokens_out=200,
        cost_usd=0.01,
        outcome="checks-failed",
        failure_output="AssertionError: expected 1 == 2",
    )
    assert ok2 is False
    assert "consecutive identical errors" in reason
    assert st.total_cost_usd == 0.02
    assert st.total_tokens_in == 1000
    assert st.total_tokens_out == 400


def test_self_heal_stops_on_budget_cap():
    st = SelfHealState(max_heal_rounds=2, caps=TaskCaps(max_usd=0.05))
    ok, reason = st.record_attempt(
        heal_round=0,
        provider="openrouter",
        model="openrouter/m",
        key_slot="OPENROUTER_API_KEY",
        cost_usd=0.06,
        outcome="checks-failed",
        failure_output="lint error",
    )
    assert ok is False
    assert "max_usd" in reason


def test_build_heal_prompt_and_structured_report():
    prompt = build_heal_prompt(
        "Fix bug",
        heal_round=1,
        max_rounds=2,
        failure_output="E   AssertionError",
        changed_files=["src/a.py"],
    )
    assert "SELF-HEAL ROUND 1/2" in prompt
    assert "src/a.py" in prompt

    report = build_structured_report(
        status="pr-opened",
        issue=77,
        title="Add feature",
        branch="agent/77-add-feature",
        runtime="ci-box",
        executor="claude",
        provider="pool",
        model="pool/agent-strong-free",
        key_slot="KEYPOOL_MASTER_KEY",
        self_heal_rounds=1,
        ci_passed=True,
        cost_usd=0.015,
        cost_breakdown=[],
        tokens_in=1200,
        tokens_out=300,
        duration_secs=12.345,
        extra={"pr_url": "[https://github.com/Mahan-film/roxira-platform/pull/999](https://github.com/Mahan-film/roxira-platform/pull/999)"},
    )
    for key in (
        "provider",
        "model",
        "self_heal_rounds",
        "ci_passed",
        "cost_usd",
        "cost_breakdown",
        "tokens_in",
        "tokens_out",
        "duration_secs",
    ):
        assert key in report
