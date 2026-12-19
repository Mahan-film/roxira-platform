import { Injectable } from '@nestjs/common';
import {
  DeadLetterListOptions,
  DurableQueueMetrics,
  DurableStepContext,
  DurableStepStatus,
  DurableWorkflowHandler,
  DurableWorkflowRecord,
  DurableWorkflowResult,
  DurableWorkflowStatus,
  DurableWorkflowStepRecord,
  EmitEventOptions,
  EmitEventResult,
  NonRetryableWorkflowError,
  RecoverWorkflowsOptions,
  RecoverySummary,
  ReplayDeadLetterOptions,
  StartWorkflowOptions,
  StepExecutionOptions,
  WorkflowEventTimeoutError,
} from '../durable-workflow.types';
import { DurableWorkflowsRepository } from '../repositories/durable-workflows.repository';

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_WORKER_ID = `worker-${process.pid}`;

class DurableSleepSuspend extends Error {
  constructor(readonly wakeupAt: Date) {
    super(`Workflow suspended until ${wakeupAt.toISOString()}`);
    this.name = 'DurableSleepSuspend';
  }
}

class DurableEventSuspend extends Error {
  constructor(
    readonly eventKey: string,
    readonly wakeupAt: Date | null,
  ) {
    super(`Workflow waiting for event "${eventKey}"`);
    this.name = 'DurableEventSuspend';
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

@Injectable()
export class DurableWorkflowEngine {
  private readonly handlers = new Map<string, DurableWorkflowHandler<Record<string, unknown>, unknown>>();

  constructor(private readonly repository: DurableWorkflowsRepository) {}

  registerWorkflow<TInput extends Record<string, unknown>, TOutput>(
    workflowName: string,
    handler: DurableWorkflowHandler<TInput, TOutput>,
  ): void {
    this.handlers.set(workflowName, handler as DurableWorkflowHandler<Record<string, unknown>, unknown>);
  }


  getRegisteredWorkflowNames(): string[] {
    return Array.from(this.handlers.keys());
  }

  async getQueueMetrics(
    tenantId: string,
    now: () => Date = () => new Date(),
  ): Promise<DurableQueueMetrics> {
    return this.repository.getQueueMetrics(tenantId, now());
  }

  /**
   * Execute a workflow record that was already atomically claimed via `FOR UPDATE SKIP LOCKED`.
   */
  async runClaimedWorkflow<TOutput = unknown>(
    claimed: DurableWorkflowRecord,
    options: { leaseOwner?: string; leaseTtlMs?: number; now?: () => Date } = {},
  ): Promise<DurableWorkflowResult<TOutput>> {
    const handler = this.handlers.get(claimed.workflowName);
    if (!handler) {
      throw new Error(`No durable workflow handler registered for "${claimed.workflowName}"`);
    }
    return this.runOnClaimedRecord<Record<string, unknown>, TOutput>(
      claimed,
      handler as DurableWorkflowHandler<Record<string, unknown>, TOutput>,
      {
        leaseOwner: options.leaseOwner ?? DEFAULT_WORKER_ID,
        leaseTtlMs: options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
        now: options.now ?? (() => new Date()),
      },
    );
  }

  async getWorkflow(tenantId: string, workflowId: string): Promise<DurableWorkflowRecord | null> {
    return this.repository.findWorkflowById(tenantId, workflowId);
  }

  async listWorkflowSteps(tenantId: string, workflowId: string): Promise<DurableWorkflowStepRecord[]> {
    return this.repository.listSteps(tenantId, workflowId);
  }

  async startOrResume<TInput extends Record<string, unknown>, TOutput>(
    tenantId: string,
    workflowName: string,
    idempotencyKey: string,
    input: TInput,
    handler: DurableWorkflowHandler<TInput, TOutput>,
    options: StartWorkflowOptions = {},
  ): Promise<DurableWorkflowResult<TOutput>> {
    const nowFn = options.now ?? (() => new Date());
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const leaseOwner = options.leaseOwner ?? DEFAULT_WORKER_ID;
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

    const wf = await this.repository.createOrGetWorkflow(tenantId, {
      workflowName,
      idempotencyKey,
      inputJson: input,
      maxAttempts,
      now: nowFn(),
    });

    if (wf.status === DurableWorkflowStatus.COMPLETED) {
      return {
        workflowId: wf.id,
        status: DurableWorkflowStatus.COMPLETED,
        output: wf.outputJson as TOutput,
        replayed: true,
        stepsExecuted: 0,
        stepsReplayed: 0,
      };
    }

    if (wf.status === DurableWorkflowStatus.SLEEPING && wf.wakeupAt && wf.wakeupAt > nowFn()) {
      return {
        workflowId: wf.id,
        status: DurableWorkflowStatus.SLEEPING,
        output: null,
        replayed: false,
        stepsExecuted: 0,
        stepsReplayed: 0,
        wakeupAt: wf.wakeupAt,
      };
    }

    if (wf.status === DurableWorkflowStatus.WAITING_EVENT && wf.waitingEventKey) {
      const arrived = await this.repository.findWorkflowEvent(tenantId, wf.id, wf.waitingEventKey);
      const timedOut = wf.wakeupAt !== null && wf.wakeupAt <= nowFn();
      if (!arrived && !timedOut) {
        return {
          workflowId: wf.id,
          status: DurableWorkflowStatus.WAITING_EVENT,
          output: null,
          replayed: false,
          stepsExecuted: 0,
          stepsReplayed: 0,
          wakeupAt: wf.wakeupAt,
          waitingEventKey: wf.waitingEventKey,
        };
      }
    }

    if (wf.status === DurableWorkflowStatus.DEAD_LETTER) {
      throw new Error(`Workflow ${wf.id} is in DEAD_LETTER; call replayDeadLetter() to re-run`);
    }

    return this.executeWorkflow(wf, handler, { leaseOwner, leaseTtlMs, now: nowFn });
  }

  /**
   * Deliver an external event/webhook payload to a tenant-scoped workflow.
   * Persists idempotently under `TenantScope` + FORCE RLS and optionally resumes
   * the waiting workflow immediately if its handler is registered.
   */
  async emitWorkflowEvent<TOutput = unknown>(
    tenantId: string,
    workflowId: string,
    eventKey: string,
    payload: unknown,
    options: EmitEventOptions = {},
  ): Promise<EmitEventResult<TOutput>> {
    const nowFn = options.now ?? (() => new Date());
    const wf = await this.repository.findWorkflowById(tenantId, workflowId);
    if (!wf) {
      throw new Error(`Workflow ${workflowId} not found for tenant ${tenantId}`);
    }

    const evt = await this.repository.recordWorkflowEvent(
      tenantId,
      workflowId,
      eventKey,
      payload,
      nowFn(),
    );

    const autoResume = options.autoResume ?? true;
    const handler = this.handlers.get(wf.workflowName);
    if (
      autoResume &&
      handler &&
      wf.status === DurableWorkflowStatus.WAITING_EVENT &&
      wf.waitingEventKey === eventKey
    ) {
      const result = await this.executeWorkflow<Record<string, unknown>, TOutput>(
        wf,
        handler as DurableWorkflowHandler<Record<string, unknown>, TOutput>,
        {
          leaseOwner: options.leaseOwner ?? DEFAULT_WORKER_ID,
          leaseTtlMs: options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
          now: nowFn,
        },
      );
      return {
        eventId: evt.id,
        workflowId,
        eventKey,
        delivered: true,
        resumed: true,
        result,
      };
    }

    return {
      eventId: evt.id,
      workflowId,
      eventKey,
      delivered: true,
      resumed: false,
    };
  }

  async listDeadLetters(
    tenantId: string,
    options: DeadLetterListOptions = {},
  ): Promise<DurableWorkflowRecord[]> {
    return this.repository.listDeadLetters(tenantId, options);
  }

  async replayDeadLetter<TOutput = unknown>(
    tenantId: string,
    workflowId: string,
    options: ReplayDeadLetterOptions = {},
  ): Promise<DurableWorkflowResult<TOutput>> {
    const nowFn = options.now ?? (() => new Date());
    const leaseOwner = options.leaseOwner ?? DEFAULT_WORKER_ID;
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const additionalAttempts = options.additionalAttempts ?? 3;

    const requeued = await this.repository.requeueDeadLetter(
      tenantId,
      workflowId,
      additionalAttempts,
      nowFn(),
    );
    if (!requeued) {
      throw new Error(`Dead-letter workflow ${workflowId} not found for tenant ${tenantId}`);
    }

    const handler = this.handlers.get(requeued.workflowName);
    if (!handler) {
      throw new Error(`No durable workflow handler registered for "${requeued.workflowName}"`);
    }

    return this.executeWorkflow<Record<string, unknown>, TOutput>(
      requeued,
      handler as DurableWorkflowHandler<Record<string, unknown>, TOutput>,
      { leaseOwner, leaseTtlMs, now: nowFn },
    );
  }

  async cancelWorkflow(
    tenantId: string,
    workflowId: string,
    reason: string,
    now: () => Date = () => new Date(),
  ): Promise<DurableWorkflowRecord | null> {
    return this.repository.cancelWorkflow(tenantId, workflowId, reason, now());
  }

  async recoverStaleWorkflows(
    tenantId: string,
    options: RecoverWorkflowsOptions = {},
  ): Promise<RecoverySummary> {
    const nowFn = options.now ?? (() => new Date());
    const limit = options.limit ?? 25;
    const leaseOwner = options.leaseOwner ?? DEFAULT_WORKER_ID;
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

    const candidates = await this.repository.findRecoverableWorkflows(tenantId, nowFn(), limit);
    const summary: RecoverySummary = {
      scanned: candidates.length,
      recovered: 0,
      sleeping: 0,
      waitingEvent: 0,
      deadLettered: 0,
      failed: 0,
      skippedUnregistered: 0,
      workflowIds: [],
    };

    for (const wf of candidates) {
      const handler = this.handlers.get(wf.workflowName);
      if (!handler) {
        summary.skippedUnregistered += 1;
        continue;
      }
      try {
        const res = await this.executeWorkflow(wf, handler, { leaseOwner, leaseTtlMs, now: nowFn });
        if (res.status === DurableWorkflowStatus.SLEEPING) {
          summary.sleeping += 1;
        } else if (res.status === DurableWorkflowStatus.WAITING_EVENT) {
          summary.waitingEvent += 1;
        } else {
          summary.recovered += 1;
        }
        summary.workflowIds.push(wf.id);
      } catch {
        const latest = await this.repository.findWorkflowById(tenantId, wf.id);
        if (latest?.status === DurableWorkflowStatus.DEAD_LETTER) {
          summary.deadLettered += 1;
        } else {
          summary.failed += 1;
        }
      }
    }

    return summary;
  }

  private async executeWorkflow<TInput extends Record<string, unknown>, TOutput>(
    workflow: DurableWorkflowRecord,
    handler: DurableWorkflowHandler<TInput, TOutput>,
    runtime: { leaseOwner: string; leaseTtlMs: number; now: () => Date },
  ): Promise<DurableWorkflowResult<TOutput>> {
    const claimNow = runtime.now();
    const leaseExpiresAt = new Date(claimNow.getTime() + runtime.leaseTtlMs);
    const claimed = await this.repository.claimWorkflowLease(
      workflow.tenantId,
      workflow.id,
      runtime.leaseOwner,
      leaseExpiresAt,
      claimNow,
    );

    if (!claimed) {
      const latest = await this.repository.findWorkflowById(workflow.tenantId, workflow.id);
      if (latest?.status === DurableWorkflowStatus.COMPLETED) {
        return {
          workflowId: latest.id,
          status: DurableWorkflowStatus.COMPLETED,
          output: latest.outputJson as TOutput,
          replayed: true,
          stepsExecuted: 0,
          stepsReplayed: 0,
        };
      }
      if (latest?.status === DurableWorkflowStatus.SLEEPING) {
        return {
          workflowId: latest.id,
          status: DurableWorkflowStatus.SLEEPING,
          output: null,
          replayed: false,
          stepsExecuted: 0,
          stepsReplayed: 0,
          wakeupAt: latest.wakeupAt,
        };
      }
      if (latest?.status === DurableWorkflowStatus.WAITING_EVENT) {
        return {
          workflowId: latest.id,
          status: DurableWorkflowStatus.WAITING_EVENT,
          output: null,
          replayed: false,
          stepsExecuted: 0,
          stepsReplayed: 0,
          wakeupAt: latest.wakeupAt,
          waitingEventKey: latest.waitingEventKey,
        };
      }
      throw new Error(`Could not claim lease for durable workflow ${workflow.id}`);
    }

    return this.runOnClaimedRecord(claimed, handler, runtime);
  }

  private async runOnClaimedRecord<TInput extends Record<string, unknown>, TOutput>(
    claimed: DurableWorkflowRecord,
    handler: DurableWorkflowHandler<TInput, TOutput>,
    runtime: { leaseOwner: string; leaseTtlMs: number; now: () => Date },
  ): Promise<DurableWorkflowResult<TOutput>> {
    let stepCounter = 0;
    let stepsExecuted = 0;
    let stepsReplayed = 0;

    const ctx: DurableStepContext = {
      tenantId: claimed.tenantId,
      workflowId: claimed.id,
      workflowName: claimed.workflowName,
      idempotencyKey: claimed.idempotencyKey,
      attemptCount: claimed.attemptCount,
      step: async <T>(
        stepKey: string,
        fn: () => Promise<T>,
        stepOptions: StepExecutionOptions = {},
      ): Promise<T> => {
        const currentIndex = stepCounter++;
        const existing = await this.repository.findStep(claimed.tenantId, claimed.id, stepKey);
        if (existing && existing.status === DurableStepStatus.COMPLETED) {
          stepsReplayed += 1;
          return existing.outputJson as T;
        }

        const maxRetries = Math.max(0, stepOptions.maxRetries ?? 0);
        const retryDelayMs = Math.max(0, stepOptions.retryDelayMs ?? 0);
        let lastErr: unknown;

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          await this.repository.recordStepStart(
            claimed.tenantId,
            claimed.id,
            stepKey,
            currentIndex,
            runtime.now(),
          );
          try {
            const output = await fn();
            await this.repository.recordStepSuccess(
              claimed.tenantId,
              claimed.id,
              stepKey,
              currentIndex,
              output,
              runtime.now(),
            );
            stepsExecuted += 1;
            return output;
          } catch (err) {
            lastErr = err;
            await this.repository.recordStepFailure(
              claimed.tenantId,
              claimed.id,
              stepKey,
              currentIndex,
              errorMessageOf(err),
              runtime.now(),
            );
            if (err instanceof NonRetryableWorkflowError) {
              throw err;
            }
            if (attempt < maxRetries) {
              await sleep(retryDelayMs);
            }
          }
        }
        throw lastErr;
      },
      sleep: async (sleepKey: string, durationMs: number): Promise<void> => {
        const currentIndex = stepCounter++;
        const stepKey = `sleep:${sleepKey}`;
        const now = runtime.now();
        const existing = await this.repository.findStep(claimed.tenantId, claimed.id, stepKey);

        if (existing && existing.status === DurableStepStatus.COMPLETED) {
          const payload = existing.outputJson as { wakeupAt?: string } | null;
          const target = payload?.wakeupAt ? new Date(payload.wakeupAt) : now;
          if (target.getTime() <= now.getTime()) {
            stepsReplayed += 1;
            return;
          }
          await this.repository.markWorkflowSleeping(claimed.tenantId, claimed.id, target, now);
          throw new DurableSleepSuspend(target);
        }

        const safeMs = Math.max(0, Math.floor(durationMs));
        const target = new Date(now.getTime() + safeMs);
        await this.repository.recordStepSuccess(
          claimed.tenantId,
          claimed.id,
          stepKey,
          currentIndex,
          { wakeupAt: target.toISOString(), durationMs: safeMs },
          now,
        );
        if (target.getTime() <= now.getTime()) {
          stepsExecuted += 1;
          return;
        }
        await this.repository.markWorkflowSleeping(claimed.tenantId, claimed.id, target, now);
        throw new DurableSleepSuspend(target);
      },
      waitForEvent: async <TPayload = unknown>(
        eventKey: string,
        timeoutMs?: number,
      ): Promise<TPayload> => {
        const currentIndex = stepCounter++;
        const recvStepKey = `event:${eventKey}`;
        const deadlineStepKey = `event_deadline:${eventKey}`;
        const now = runtime.now();

        const cached = await this.repository.findStep(claimed.tenantId, claimed.id, recvStepKey);
        if (cached && cached.status === DurableStepStatus.COMPLETED) {
          stepsReplayed += 1;
          return cached.outputJson as TPayload;
        }

        const arrived = await this.repository.findWorkflowEvent(
          claimed.tenantId,
          claimed.id,
          eventKey,
        );
        if (arrived) {
          await this.repository.markEventConsumed(claimed.tenantId, claimed.id, eventKey, now);
          await this.repository.recordStepSuccess(
            claimed.tenantId,
            claimed.id,
            recvStepKey,
            currentIndex,
            arrived.payloadJson,
            now,
          );
          stepsExecuted += 1;
          return arrived.payloadJson as TPayload;
        }

        let deadline: Date | null = null;
        if (timeoutMs !== undefined && timeoutMs !== null) {
          const existingDeadline = await this.repository.findStep(
            claimed.tenantId,
            claimed.id,
            deadlineStepKey,
          );
          if (existingDeadline && existingDeadline.status === DurableStepStatus.COMPLETED) {
            const meta = existingDeadline.outputJson as { deadlineAt?: string } | null;
            deadline = meta?.deadlineAt ? new Date(meta.deadlineAt) : null;
          } else {
            deadline = new Date(now.getTime() + Math.max(0, Math.floor(timeoutMs)));
            await this.repository.recordStepSuccess(
              claimed.tenantId,
              claimed.id,
              deadlineStepKey,
              currentIndex,
              { deadlineAt: deadline.toISOString() },
              now,
            );
          }
          if (deadline && deadline.getTime() <= now.getTime()) {
            const timeoutErr = new WorkflowEventTimeoutError(eventKey);
            await this.repository.recordStepFailure(
              claimed.tenantId,
              claimed.id,
              recvStepKey,
              currentIndex,
              timeoutErr.message,
              now,
            );
            throw timeoutErr;
          }
        }

        await this.repository.markWorkflowWaitingEvent(
          claimed.tenantId,
          claimed.id,
          eventKey,
          deadline,
          now,
        );
        throw new DurableEventSuspend(eventKey, deadline);
      },
    };

    try {
      const output = await handler(ctx, claimed.inputJson as TInput);
      await this.repository.markWorkflowCompleted(
        claimed.tenantId,
        claimed.id,
        output,
        runtime.now(),
      );
      return {
        workflowId: claimed.id,
        status: DurableWorkflowStatus.COMPLETED,
        output,
        replayed: stepsReplayed > 0 && stepsExecuted === 0,
        stepsExecuted,
        stepsReplayed,
      };
    } catch (err) {
      if (err instanceof DurableSleepSuspend) {
        return {
          workflowId: claimed.id,
          status: DurableWorkflowStatus.SLEEPING,
          output: null,
          replayed: false,
          stepsExecuted,
          stepsReplayed,
          wakeupAt: err.wakeupAt,
        };
      }
      if (err instanceof DurableEventSuspend) {
        return {
          workflowId: claimed.id,
          status: DurableWorkflowStatus.WAITING_EVENT,
          output: null,
          replayed: false,
          stepsExecuted,
          stepsReplayed,
          wakeupAt: err.wakeupAt,
          waitingEventKey: err.eventKey,
        };
      }
      const errMsg = errorMessageOf(err);
      const exhausted = claimed.attemptCount >= claimed.maxAttempts;
      if (
        err instanceof NonRetryableWorkflowError ||
        err instanceof WorkflowEventTimeoutError ||
        exhausted
      ) {
        await this.repository.markWorkflowDeadLetter(
          claimed.tenantId,
          claimed.id,
          errMsg,
          runtime.now(),
        );
      } else {
        await this.repository.markWorkflowFailed(
          claimed.tenantId,
          claimed.id,
          errMsg,
          runtime.now(),
        );
      }
      throw err;
    }
  }
}
