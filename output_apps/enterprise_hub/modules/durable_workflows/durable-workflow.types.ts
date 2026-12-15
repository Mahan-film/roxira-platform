export enum DurableWorkflowStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  SLEEPING = 'SLEEPING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  DEAD_LETTER = 'DEAD_LETTER',
  CANCELLED = 'CANCELLED',
}

export enum DurableStepStatus {
  RUNNING = 'RUNNING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

export interface DurableWorkflowRecord {
  id: string;
  tenantId: string;
  workflowName: string;
  idempotencyKey: string;
  status: DurableWorkflowStatus;
  inputJson: Record<string, unknown>;
  outputJson: unknown | null;
  errorMessage: string | null;
  attemptCount: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  wakeupAt: Date | null;
  deadLetteredAt: Date | null;
  deadLetterReason: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DurableWorkflowStepRecord {
  id: string;
  tenantId: string;
  workflowId: string;
  stepKey: string;
  stepIndex: number;
  status: DurableStepStatus;
  outputJson: unknown | null;
  errorMessage: string | null;
  attemptCount: number;
  startedAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StartWorkflowOptions {
  maxAttempts?: number;
  leaseOwner?: string;
  leaseTtlMs?: number;
  now?: () => Date;
}

export interface StepExecutionOptions {
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface DurableStepContext {
  readonly tenantId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly idempotencyKey: string;
  readonly attemptCount: number;
  step<T>(
    stepKey: string,
    fn: () => Promise<T>,
    options?: StepExecutionOptions,
  ): Promise<T>;
  /**
   * Durable sleep persisted in PostgreSQL (`wakeup_at`). Releases the worker immediately
   * when the target wakeup timestamp is in the future; resumes on recovery without
   * re-executing prior completed steps.
   */
  sleep(sleepKey: string, durationMs: number): Promise<void>;
}

export type DurableWorkflowHandler<TInput = Record<string, unknown>, TOutput = unknown> = (
  ctx: DurableStepContext,
  input: TInput,
) => Promise<TOutput>;

export interface DurableWorkflowResult<TOutput = unknown> {
  workflowId: string;
  status: DurableWorkflowStatus;
  output: TOutput | null;
  replayed: boolean;
  stepsExecuted: number;
  stepsReplayed: number;
  wakeupAt?: Date | null;
}

export interface RecoverWorkflowsOptions {
  limit?: number;
  leaseOwner?: string;
  leaseTtlMs?: number;
  now?: () => Date;
}

export interface RecoverySummary {
  scanned: number;
  recovered: number;
  sleeping: number;
  deadLettered: number;
  failed: number;
  skippedUnregistered: number;
  workflowIds: string[];
}

export interface DeadLetterListOptions {
  workflowName?: string;
  limit?: number;
}

export interface ReplayDeadLetterOptions {
  leaseOwner?: string;
  leaseTtlMs?: number;
  additionalAttempts?: number;
  now?: () => Date;
}

/** Throw inside a step/workflow to move immediately to DEAD_LETTER without further retries. */
export class NonRetryableWorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableWorkflowError';
  }
}
