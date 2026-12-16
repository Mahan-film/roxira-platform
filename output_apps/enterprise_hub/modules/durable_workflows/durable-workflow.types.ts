export enum DurableWorkflowStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  SLEEPING = 'SLEEPING',
  WAITING_EVENT = 'WAITING_EVENT',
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
  waitingEventKey: string | null;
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

export interface DurableWorkflowEventRecord {
  id: string;
  tenantId: string;
  workflowId: string;
  eventKey: string;
  payloadJson: unknown;
  consumedAt: Date | null;
  createdAt: Date;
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
  sleep(sleepKey: string, durationMs: number): Promise<void>;
  /**
   * Durable recv: suspends workflow in `WAITING_EVENT` until `emitWorkflowEvent()`
   * delivers `eventKey` for this workflow & tenant (or `timeoutMs` expires).
   */
  waitForEvent<TPayload = unknown>(eventKey: string, timeoutMs?: number): Promise<TPayload>;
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
  waitingEventKey?: string | null;
}

export interface EmitEventOptions {
  autoResume?: boolean;
  leaseOwner?: string;
  leaseTtlMs?: number;
  now?: () => Date;
}

export interface EmitEventResult<TOutput = unknown> {
  eventId: string;
  workflowId: string;
  eventKey: string;
  delivered: boolean;
  resumed: boolean;
  result?: DurableWorkflowResult<TOutput>;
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
  waitingEvent: number;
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

export class NonRetryableWorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableWorkflowError';
  }
}

export class WorkflowEventTimeoutError extends Error {
  constructor(readonly eventKey: string, message?: string) {
    super(message ?? `Timed out waiting for durable workflow event "${eventKey}"`);
    this.name = 'WorkflowEventTimeoutError';
  }
}
export interface ClaimedDueWorkflow {
  workflow: DurableWorkflowRecord;
  previousStatus: DurableWorkflowStatus;
}

export interface DurableQueueMetrics {
  tenantId: string;
  counts: Record<DurableWorkflowStatus, number>;
  total: number;
  activeQueued: number;
  oldestQueuedAt: Date | null;
  oldestQueuedAgeMs: number | null;
  dlqRate: number;
  waitingEventRate: number;
  computedAt: Date;
}

export interface SchedulerSweepOptions {
  limit?: number;
  leaseOwner?: string;
  leaseTtlMs?: number;
  now?: () => Date;
}

export interface SchedulerSweepSummary {
  tenantId: string;
  wokenSleeping: number;
  expiredEventsDeadLettered: number;
  recoveredStaleLocks: number;
  resumedPendingOrEvent: number;
  completed: number;
  reSuspended: number;
  deadLetteredOnRun: number;
  failed: number;
  claimedWorkflowIds: string[];
}
