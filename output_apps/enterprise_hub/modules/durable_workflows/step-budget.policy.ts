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

  private assertProjected(projected: StepBudgetUsage): void {
    if (projected.stepsExecuted > this.limits.maxSteps) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_STEPS',
        projected,
        this.limits,
        `tenant=${this.tenantId} steps=${projected.stepsExecuted} > maxSteps=${this.limits.maxSteps}`,
      );
    }
    if (projected.activeElapsedMs > this.limits.maxDurationMs) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_DURATION',
        projected,
        this.limits,
        `tenant=${this.tenantId} activeElapsedMs=${projected.activeElapsedMs} > maxDurationMs=${this.limits.maxDurationMs}`,
      );
    }
    if (projected.externalCallsUsed > this.limits.maxExternalCalls) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_EXTERNAL_CALLS',
        projected,
        this.limits,
        `tenant=${this.tenantId} externalCalls=${projected.externalCallsUsed} > maxExternalCalls=${this.limits.maxExternalCalls}`,
      );
    }
    if (projected.tokensUsed > this.limits.maxTokenBudget) {
      throw new AgentStepBudgetExceededError(
        'BUDGET_EXCEEDED_TOKENS',
        projected,
        this.limits,
        `tenant=${this.tenantId} tokens=${projected.tokensUsed} > maxTokenBudget=${this.limits.maxTokenBudget}`,
      );
    }
  }

  /** Pre-step gate: callers MUST invoke before executing a step with side effects. */
  assertBeforeStep(opts: { activeStepDurationMs?: number; externalCall?: boolean; estimatedTokens?: number } = {}): void {
    const projected: StepBudgetUsage = {
      stepsExecuted: this.stepsExecuted + 1,
      activeElapsedMs: this.activeElapsedMs + Math.max(0, opts.activeStepDurationMs ?? 0),
      externalCallsUsed: this.externalCallsUsed + (opts.externalCall ? 1 : 0),
      tokensUsed: this.tokensUsed + Math.max(0, opts.estimatedTokens ?? 0),
    };
    this.assertProjected(projected);
  }

  /**
   * Post-step accounting safety net: validates ALL projected limits BEFORE mutating internal counters,
   * so throwing AgentStepBudgetExceededError never leaves counters in an over-budget state.
   */
  recordCompletion(opts: { activeStepDurationMs?: number; externalCall?: boolean; tokensUsed?: number } = {}): void {
    const projected: StepBudgetUsage = {
      stepsExecuted: this.stepsExecuted + 1,
      activeElapsedMs: this.activeElapsedMs + Math.max(0, opts.activeStepDurationMs ?? 0),
      externalCallsUsed: this.externalCallsUsed + (opts.externalCall ? 1 : 0),
      tokensUsed: this.tokensUsed + (opts.tokensUsed && opts.tokensUsed > 0 ? opts.tokensUsed : 0),
    };
    this.assertProjected(projected);
    this.stepsExecuted = projected.stepsExecuted;
    this.activeElapsedMs = projected.activeElapsedMs;
    this.externalCallsUsed = projected.externalCallsUsed;
    this.tokensUsed = projected.tokensUsed;
  }
}
