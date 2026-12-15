export enum DurableWorkflowStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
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
}

export type DurableWorkflowHandler<TInput = Record<string, unknown>, TOutput = unknown> = (
  ctx: DurableStepContext,
  input: TInput,
) => Promise<TOutput>;

export interface DurableWorkflowResult<TOutput = unknown> {
  workflowId: string;
  status: DurableWorkflowStatus;
  output: TOutput;
  replayed: boolean;
  stepsExecuted: number;
  stepsReplayed: number;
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
  failed: number;
  skippedUnregistered: number;
  workflowIds: string[];
}
