import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  DurableWorkflowStatus,
  SchedulerSweepOptions,
  SchedulerSweepSummary,
} from '../durable-workflow.types';
import { DurableWorkflowsRepository } from '../repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './durable-workflow.engine';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_LEASE_TTL_MS = 60_000;

export function isSchedulerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === 'test') {
    return false;
  }
  const raw = String(env.DURABLE_WORKFLOW_SCHEDULER_ENABLED ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Background poller for Durable Workflows (off by default — requires
 * `DURABLE_WORKFLOW_SCHEDULER_ENABLED=1` so Burn-in and tests are never affected).
 *
 * On each tick per registered tenant (strictly inside TenantScope + FORCE RLS):
 *  1. Moves expired WAITING_EVENT workflows without matching events to DEAD_LETTER (`FOR UPDATE SKIP LOCKED`).
 *  2. Atomically claims due SLEEPING, stale-lock RUNNING, event-ready WAITING_EVENT, and retryable
 *     PENDING/FAILED workflows (`FOR UPDATE SKIP LOCKED`) and executes them through DurableWorkflowEngine.
 */
@Injectable()
export class DurableWorkflowSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DurableWorkflowSchedulerService.name);
  private readonly tenantIds = new Set<string>();
  private tenantProvider: (() => Promise<string[]>) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(
    private readonly repository: DurableWorkflowsRepository,
    private readonly engine: DurableWorkflowEngine,
  ) {}

  registerTenant(tenantId: string): void {
    if (tenantId && tenantId.trim()) {
      this.tenantIds.add(tenantId.trim());
    }
  }

  setTenantProvider(provider: () => Promise<string[]>): void {
    this.tenantProvider = provider;
  }

  isLoopActive(): boolean {
    return this.timer !== null;
  }

  onModuleInit(): void {
    if (!isSchedulerEnabled(process.env)) {
      return;
    }
    const rawInterval = Number(process.env.DURABLE_WORKFLOW_POLL_INTERVAL_MS ?? DEFAULT_POLL_INTERVAL_MS);
    const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 500 ? rawInterval : DEFAULT_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tickOnce();
    }, intervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    this.logger.log(`DurableWorkflowSchedulerService enabled (poll=${intervalMs}ms)`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tickOnce(options: SchedulerSweepOptions = {}): Promise<SchedulerSweepSummary[]> {
    if (this.sweeping) {
      return [];
    }
    this.sweeping = true;
    try {
      const tenants = await this.resolveTenants();
      const summaries: SchedulerSweepSummary[] = [];
      for (const tenantId of tenants) {
        try {
          summaries.push(await this.sweepTenant(tenantId, options));
        } catch (err) {
          this.logger.error(
            `Durable scheduler sweep failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return summaries;
    } finally {
      this.sweeping = false;
    }
  }

  async sweepTenant(
    tenantId: string,
    options: SchedulerSweepOptions = {},
  ): Promise<SchedulerSweepSummary> {
    const nowFn = options.now ?? (() => new Date());
    const limit = options.limit ?? DEFAULT_BATCH_LIMIT;
    const leaseOwner = options.leaseOwner ?? `scheduler-${process.pid}`;
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

    const summary: SchedulerSweepSummary = {
      tenantId,
      wokenSleeping: 0,
      expiredEventsDeadLettered: 0,
      recoveredStaleLocks: 0,
      resumedPendingOrEvent: 0,
      completed: 0,
      reSuspended: 0,
      deadLetteredOnRun: 0,
      failed: 0,
      claimedWorkflowIds: [],
    };

    // 1. Move expired WAITING_EVENT workflows straight to DEAD_LETTER (SKIP LOCKED)
    const expired = await this.repository.deadLetterExpiredWaitingEvents(tenantId, nowFn(), limit);
    summary.expiredEventsDeadLettered = expired.length;

    // 2. Claim due SLEEPING / stale RUNNING / event-ready / retryable workflows (SKIP LOCKED)
    const registeredNames = this.engine.getRegisteredWorkflowNames();
    if (registeredNames.length === 0) {
      return summary;
    }

    const claimNow = nowFn();
    const leaseExpiresAt = new Date(claimNow.getTime() + leaseTtlMs);
    const claimedBatch = await this.repository.claimDueWorkflowBatchSkipLocked(tenantId, {
      leaseOwner,
      leaseExpiresAt,
      now: claimNow,
      limit,
      workflowNames: registeredNames,
    });

    for (const item of claimedBatch) {
      summary.claimedWorkflowIds.push(item.workflow.id);
      if (item.previousStatus === DurableWorkflowStatus.SLEEPING) {
        summary.wokenSleeping += 1;
      } else if (item.previousStatus === DurableWorkflowStatus.RUNNING) {
        summary.recoveredStaleLocks += 1;
      } else {
        summary.resumedPendingOrEvent += 1;
      }

      try {
        const res = await this.engine.runClaimedWorkflow(item.workflow, {
          leaseOwner,
          leaseTtlMs,
          now: nowFn,
        });
        if (res.status === DurableWorkflowStatus.COMPLETED) {
          summary.completed += 1;
        } else if (
          res.status === DurableWorkflowStatus.SLEEPING ||
          res.status === DurableWorkflowStatus.WAITING_EVENT
        ) {
          summary.reSuspended += 1;
        }
      } catch {
        const latest = await this.repository.findWorkflowById(tenantId, item.workflow.id);
        if (latest?.status === DurableWorkflowStatus.DEAD_LETTER) {
          summary.deadLetteredOnRun += 1;
        } else {
          summary.failed += 1;
        }
      }
    }

    return summary;
  }

  private async resolveTenants(): Promise<string[]> {
    const out = new Set<string>(this.tenantIds);
    if (this.tenantProvider) {
      const dynamic = await this.tenantProvider();
      for (const id of dynamic) {
        if (id && id.trim()) out.add(id.trim());
      }
    }
    return Array.from(out);
  }
}
