import { Injectable } from '@nestjs/common';
import {
  DurableStepContext,
  DurableStepStatus,
  DurableWorkflowHandler,
  DurableWorkflowRecord,
  DurableWorkflowResult,
  DurableWorkflowStatus,
  RecoverWorkflowsOptions,
  RecoverySummary,
  StartWorkflowOptions,
  StepExecutionOptions,
} from '../durable-workflow.types';
import { DurableWorkflowsRepository } from '../repositories/durable-workflows.repository';

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_WORKER_ID = `worker-${process.pid}`;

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

    return this.executeWorkflow(wf, handler, { leaseOwner, leaseTtlMs, now: nowFn });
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
        await this.executeWorkflow(wf, handler, { leaseOwner, leaseTtlMs, now: nowFn });
        summary.recovered += 1;
        summary.workflowIds.push(wf.id);
      } catch {
        summary.failed += 1;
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
      throw new Error(`Could not claim lease for durable workflow ${workflow.id}`);
    }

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
            if (attempt < maxRetries) {
              await sleep(retryDelayMs);
            }
          }
        }
        throw lastErr;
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
      await this.repository.markWorkflowFailed(
        claimed.tenantId,
        claimed.id,
        errorMessageOf(err),
        runtime.now(),
      );
      throw err;
    }
  }
}
