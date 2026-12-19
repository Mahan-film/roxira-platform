"""Self-Heal / Stop-Hook Loop helpers for Factory v2.

Integrates `task_caps.CapTracker` and `run_ledger.error_hash` so an autonomous
coding run can run `scripts/dev/local_ci.sh --affected` and attempt up to 2
targeted self-heal rounds before opening a PR, stopping early on repeated
identical failures or budget/wall-time caps.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from src.factory_pipeline.run_ledger import error_hash
from src.factory_pipeline.task_caps import CapTracker, TaskCaps

DEFAULT_CI_COMMAND = "bash scripts/dev/local_ci.sh --affected"
DEFAULT_MAX_HEAL_ROUNDS = 2
MAX_ERROR_CONTEXT_CHARS = 3500
_CODE_FENCE = chr(96) * 3


@dataclass(frozen=True)
class AttemptCost:
    attempt: int
    heal_round: int
    provider: str
    model: str
    key_slot: str
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    duration_secs: float = 0.0
    outcome: str = "ok"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class SelfHealState:
    max_heal_rounds: int = DEFAULT_MAX_HEAL_ROUNDS
    caps: TaskCaps = field(default_factory=lambda: TaskCaps(strike_limit=2))
    tracker: CapTracker = field(init=False)
    attempts: list[AttemptCost] = field(default_factory=list)
    heal_rounds_used: int = 0
    stop_reason: str = ""

    def __post_init__(self) -> None:
        self.tracker = CapTracker(caps=self.caps)

    def record_attempt(
        self,
        *,
        heal_round: int,
        provider: str,
        model: str,
        key_slot: str,
        tokens_in: int = 0,
        tokens_out: int = 0,
        cost_usd: float = 0.0,
        duration_secs: float = 0.0,
        outcome: str = "ok",
        failure_output: str | None = None,
    ) -> tuple[bool, str]:
        """Record an execution/check attempt and decide whether another heal round is allowed.

        Returns `(should_continue, reason)`.
        """
        turn = len(self.attempts) + 1
        self.attempts.append(
            AttemptCost(
                attempt=turn,
                heal_round=heal_round,
                provider=provider,
                model=model,
                key_slot=key_slot,
                tokens_in=tokens_in,
                tokens_out=tokens_out,
                cost_usd=round(cost_usd, 6),
                duration_secs=round(duration_secs, 3),
                outcome=outcome,
            )
        )
        sig = error_hash(failure_output.strip()) if failure_output else None
        action = self.tracker.record(
            turn=turn,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            usd=cost_usd,
            error_signature=sig,
        )
        if action.parked:
            self.stop_reason = action.reason
            return False, action.reason
        if heal_round >= self.max_heal_rounds:
            self.stop_reason = f"max self-heal rounds ({self.max_heal_rounds}) reached"
            return False, self.stop_reason
        return True, ""

    @property
    def total_cost_usd(self) -> float:
        return round(sum(a.cost_usd for a in self.attempts), 6)

    @property
    def total_tokens_in(self) -> int:
        return sum(a.tokens_in for a in self.attempts)

    @property
    def total_tokens_out(self) -> int:
        return sum(a.tokens_out for a in self.attempts)

    def cost_breakdown(self) -> list[dict[str, Any]]:
        return [a.to_dict() for a in self.attempts]


def build_heal_prompt(
    base_prompt: str,
    *,
    heal_round: int,
    max_rounds: int,
    failure_output: str,
    changed_files: list[str],
    audit_feedback: str = "",
) -> str:
    """Construct a focused follow-up prompt instructing the agent to fix CI/quality failures."""
    parts = [p for p in ((failure_output or "").strip(), (audit_feedback or "").strip()) if p]
    trimmed = "\n\n".join(parts)
    if len(trimmed) > MAX_ERROR_CONTEXT_CHARS:
        trimmed = "...[truncated]...\n" + trimmed[-MAX_ERROR_CONTEXT_CHARS:]
    files_block = "\n".join(f"- {f}" for f in changed_files[:40]) or "- (none)"
    return (
        f"{base_prompt}\n\n"
        f"--- SELF-HEAL ROUND {heal_round}/{max_rounds} ---\n"
        "Your previous edits failed automated verification checks. Fix ONLY the errors below "
        "without reverting working changes or touching any denylisted path.\n\n"
        f"Currently changed files:\n{files_block}\n\n"
        f"Verification failure output:\n{_CODE_FENCE}\n{trimmed}\n{_CODE_FENCE}\n"
    )


def build_structured_report(
    *,
    status: str,
    issue: int,
    title: str,
    branch: str,
    runtime: str,
    executor: str,
    provider: str,
    model: str,
    key_slot: str,
    self_heal_rounds: int,
    ci_passed: bool,
    cost_usd: float,
    cost_breakdown: list[dict[str, Any]],
    tokens_in: int,
    tokens_out: int,
    duration_secs: float,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build the standardized Factory v2 JSON result payload."""
    payload: dict[str, Any] = {
        "status": status,
        "issue": issue,
        "title": title,
        "branch": branch,
        "runtime": runtime,
        "executor": executor,
        "provider": provider,
        "model": model,
        "key_slot": key_slot,
        "self_heal_rounds": self_heal_rounds,
        "ci_passed": ci_passed,
        "cost_usd": round(cost_usd, 6),
        "cost_breakdown": cost_breakdown,
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "duration_secs": round(duration_secs, 3),
    }
    if extra:
        payload.update(extra)
    return payload
