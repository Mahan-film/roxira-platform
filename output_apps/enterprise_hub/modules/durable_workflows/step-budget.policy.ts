export type StepBudgetLimits = {
  maxSteps: number;
  maxDurationMs: number;
  maxExternalCalls: number;
  /** Maximum LLM/agent token budget (in tokens) allowed per workflow execution. */
  maxTokenBudget: number;
};

export type StepBudgetUsage = {
  stepsExecuted: number;
  activeElapsedMs: number;
  externalCallsUsed: number;
  tokensUsed: number;
};

export type BudgetViolationCode =
  | 'BUDGET_EXCEEDED_STEPS'
  | 'BUDGET_EXCEEDED_DURATION'
  | 'BUDGET_EXCEEDED_EXTERNAL_CALLS'
  | 'BUDGET_EXCEEDED_TOKENS';

export class AgentStepBudgetExceededError extends Error {
  readonly code: BudgetViolationCode;
  readonly usage: StepBudgetUsage;
  readonly limits: StepBudgetLimits;

  constructor(code: BudgetViolationCode, usage: StepBudgetUsage, limits: StepBudgetLimits, detail: string) {
    super(`BUDGET_EXCEEDED [${code}]: ${detail}`);
    this.name = 'AgentStepBudgetExceededError';
    this.code = code;
    this.usage = usage;
    this.limits = limits;
  }
}

export const DEFAULT_MAX_STEPS = 32;
export const DEFAULT_MAX_DURATION_MS = 120_000;
export const DEFAULT_MAX_EXTERNAL_CALLS = 16;
export const DEFAULT_MAX_TOKEN_BUDGET = 120_000;

export const DEFAULT_AGENT_BUDGET: StepBudgetLimits = {
  maxSteps: DEFAULT_MAX_STEPS,
  maxDurationMs: DEFAULT_MAX_DURATION_MS,
  maxExternalCalls: DEFAULT_MAX_EXTERNAL_CALLS,
  maxTokenBudget: DEFAULT_MAX_TOKEN_BUDGET,
};

export class AgentStepBudgetTracker {
  readonly tenantId: string;
  readonly limits: StepBudgetLimits;
  private stepsExecuted = 0;
  private activeElapsedMs = 0;
  private externalCallsUsed = 0;
  private tokensUsed = 0;

  constructor(tenantId: string, limits: Partial<StepBudgetLimits> = {}) {
    this.tenantId = tenantId;
    this.limits = {
      maxSteps: limits.maxSteps ?? DEFAULT_AGENT_BUDGET.maxSteps,
      maxDurationMs: limits.maxDurationMs ?? DEFAULT_AGENT_BUDGET.maxDurationMs,
      maxExternalCalls: limits.maxExternalCalls ?? DEFAULT_AGENT_BUDGET.maxExternalCalls,
      maxTokenBudget: limits.maxTokenBudget ?? DEFAULT_AGENT_BUDGET.maxTokenBudget,
    };
  }

  usage(): StepBudgetUsage {
    return {
      stepsExecuted: this.stepsExecuted,
      activeElapsedMs: this.activeElapsedMs,
      externalCallsUsed: this.externalCallsUsed,
      tokensUsed: this.tokensUsed,
    };
  }

  /** Pre-step gate: callers MUST invoke before executing a step with side effects. */
  assertBeforeStep(opts: { activeStepDurationMs?: number; externalCall?: boolean; estimatedTokens?: number } = {}): void {
    const nextSteps = this.stepsExecuted + 1;
    const nextActiveMs = this.activeElapsedMs + Math.max(0, opts.activeStepDurationMs ?? 0);
    const nextCalls = this.externalCallsUsed + (opts.externalCall ? 1 : 0);
    const nextTokens = this.tokensUsed + Math.max(0, opts.estimatedTokens ?? 0);
    const projected: StepBudgetUsage = {
      stepsExecuted: nextSteps,
      activeElapsedMs: nextActiveMs,
      externalCallsUsed: nextCalls,
      tokensUsed: nextTokens,
    };
    if (nextSteps > this.limits.maxSteps) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_STEPS',
        projected,
        this.limits,
        `tenant=${this.tenantId} steps=${nextSteps} > maxSteps=${this.limits.maxSteps}`,
      );
    }
    if (nextActiveMs > this.limits.maxDurationMs) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_DURATION',
        projected,
        this.limits,
        `tenant=${this.tenantId} activeElapsedMs=${nextActiveMs} > maxDurationMs=${this.limits.maxDurationMs}`,
      );
    }
    if (nextCalls > this.limits.maxExternalCalls) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_EXTERNAL_CALLS',
        projected,
        this.limits,
        `tenant=${this.tenantId} externalCalls=${nextCalls} > maxExternalCalls=${this.limits.maxExternalCalls}`,
      );
    }
    if (nextTokens > this.limits.maxTokenBudget) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_TOKENS',
        projected,
        this.limits,
        `tenant=${this.tenantId} tokens=${nextTokens} > maxTokenBudget=${this.limits.maxTokenBudget}`,
      );
    }
  }

  /**
   * Post-step accounting safety net: validates actual token usage BEFORE mutating internal counters,
   * so throwing AgentStepBudgetExceededError never leaves counters in a corrupted over-budget state.
   */
  recordCompletion(opts: { activeStepDurationMs?: number; externalCall?: boolean; tokensUsed?: number } = {}): void {
    const addedDuration = Math.max(0, opts.activeStepDurationMs ?? 0);
    const addedTokens = opts.tokensUsed && opts.tokensUsed > 0 ? opts.tokensUsed : 0;
    const projectedTokens = this.tokensUsed + addedTokens;
    if (projectedTokens > this.limits.maxTokenBudget) {
      const projectedUsage: StepBudgetUsage = {
        stepsExecuted: this.stepsExecuted + 1,
        activeElapsedMs: this.activeElapsedMs + addedDuration,
        externalCallsUsed: this.externalCallsUsed + (opts.externalCall ? 1 : 0),
        tokensUsed: projectedTokens,
      };
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_TOKENS',
        projectedUsage,
        this.limits,
        `tenant=${this.tenantId} tokensUsed=${projectedTokens} > maxTokenBudget=${this.limits.maxTokenBudget}`,
      );
    }
    this.stepsExecuted += 1;
    this.activeElapsedMs += addedDuration;
    if (opts.externalCall) this.externalCallsUsed += 1;
    this.tokensUsed = projectedTokens;
  }
}
