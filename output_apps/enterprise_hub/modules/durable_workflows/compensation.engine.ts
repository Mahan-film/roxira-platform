import { EntityManager } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import { DurableWorkflowStatus } from './durable-workflow.types';

export type CompensationPhaseStatus = 'NONE' | 'COMPENSATED' | 'COMPENSATION_FAILED';

export type PersistedCompensationRecord = {
  workflowId: string;
  tenantId: string;
  stepKey: string;
  order: number;
  status: 'REGISTERED' | 'COMPENSATED' | 'COMPENSATION_FAILED';
  errorMessage?: string;
};

/**
 * Persistence contract for Saga compensations.
 * @internal Implementations touching tenant-scoped tables MUST enforce PostgreSQL FORCE RLS
 * via TenantScope (set_config('app.tenant_id', $1, true)).
 */
export type CompensationPersistenceStore = {
  saveRegistered: (rec: PersistedCompensationRecord, manager?: EntityManager) => Promise<void>;
  markStatus: (
    tenantId: string,
    workflowId: string,
    stepKey: string,
    status: 'COMPENSATED' | 'COMPENSATION_FAILED',
    errorMessage?: string,
    manager?: EntityManager,
  ) => Promise<void>;
  loadForWorkflow: (
    tenantId: string,
    workflowId: string,
    manager?: EntityManager,
  ) => Promise<PersistedCompensationRecord[]>;
};

export type RegisteredCompensation = {
  stepKey: string;
  order: number;
  compensate: () => Promise<void>;
  metadata?: Record<string, unknown>;
};

export type CompensationExecutionRecord = {
  stepKey: string;
  order: number;
  status: 'COMPENSATED' | 'COMPENSATION_FAILED';
  errorMessage?: string;
};

export type CompensationReport = {
  workflowId: string;
  tenantId: string;
  phaseStatus: CompensationPhaseStatus;
  triggerReason: string;
  dlqEscalated: boolean;
  dlqReason?: string;
  records: CompensationExecutionRecord[];
};

/**
 * Per-workflow stateful Saga compensation runner.
 * Keyed uniquely by `stepKey` (matching the DB unique constraint on tenant_id, workflow_id, step_key)
 * so retries supersede prior registrations instead of accumulating duplicate/stale entries.
 */
export class SagaCompensationEngine {
  private readonly entriesByKey = new Map<string, RegisteredCompensation>();
  private readonly compensatedKeys = new Set<string>();
  private readonly fallbackHandlers = new Map<string, () => Promise<void>>();
  private readonly store?: CompensationPersistenceStore;
  private readonly tenantScope?: TenantScope;
  private seq = 0;

  constructor(store?: CompensationPersistenceStore, tenantScope?: TenantScope) {
    this.store = store;
    this.tenantScope = tenantScope;
  }

  private async runScoped<T>(tenantId: string, fn: (manager?: EntityManager) => Promise<T>): Promise<T> {
    if (this.tenantScope) {
      return this.tenantScope.run(tenantId, (manager) => fn(manager));
    }
    return fn(undefined);
  }

  register(stepKey: string, compensate: () => Promise<void>, metadata?: Record<string, unknown>): void {
    const order = this.seq++;
    this.fallbackHandlers.set(stepKey, compensate);
    this.entriesByKey.set(stepKey, { stepKey, order, compensate, metadata });
  }

  async registerDurable(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    compensate: () => Promise<void>,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const order = this.seq++;
    this.fallbackHandlers.set(stepKey, compensate);
    this.entriesByKey.set(stepKey, { stepKey, order, compensate, metadata });
    if (this.store) {
      const store = this.store;
      await this.runScoped(tenantId, (manager) =>
        store.saveRegistered({ workflowId, tenantId, stepKey, order, status: 'REGISTERED' }, manager),
      );
    }
  }

  /** Returns in-memory registered entries for the current process instance in registration order. */
  listRegistered(): ReadonlyArray<RegisteredCompensation> {
    return [...this.entriesByKey.values()].sort((a, b) => a.order - b.order);
  }

  async rollbackAll(
    tenantId: string,
    workflowId: string,
    triggerReason: string,
    onEscalateDlq?: (reason: string) => Promise<void>,
  ): Promise<CompensationReport> {
    if (this.store) {
      const store = this.store;
      const prior = await this.runScoped(tenantId, (manager) => store.loadForWorkflow(tenantId, workflowId, manager));
      for (const p of prior) {
        if (p.status === 'COMPENSATED') {
          this.compensatedKeys.add(p.stepKey);
          continue;
        }
        // Re-hydrate REGISTERED or COMPENSATION_FAILED entries across restarts using latest bound handler
        if (!this.entriesByKey.has(p.stepKey)) {
          const handler = this.fallbackHandlers.get(p.stepKey);
          if (handler) {
            this.entriesByKey.set(p.stepKey, { stepKey: p.stepKey, order: p.order, compensate: handler });
          }
        }
      }
    }
    if (this.entriesByKey.size === 0) {
      return { workflowId, tenantId, phaseStatus: 'NONE', triggerReason, dlqEscalated: false, records: [] };
    }
    const records: CompensationExecutionRecord[] = [];
    const failedDetails: string[] = [];
    const reversed = [...this.entriesByKey.values()].sort((a, b) => b.order - a.order);

    for (const item of reversed) {
      if (this.compensatedKeys.has(item.stepKey)) {
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATED' });
        continue;
      }
      try {
        await item.compensate();
        this.compensatedKeys.add(item.stepKey);
        if (this.store) {
          const store = this.store;
          await this.runScoped(tenantId, (manager) =>
            store.markStatus(tenantId, workflowId, item.stepKey, 'COMPENSATED', undefined, manager),
          );
        }
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATED' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failedDetails.push(`${item.stepKey}: ${msg}`);
        if (this.store) {
          const store = this.store;
          await this.runScoped(tenantId, (manager) =>
            store.markStatus(tenantId, workflowId, item.stepKey, 'COMPENSATION_FAILED', msg, manager),
          );
        }
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATION_FAILED', errorMessage: msg });
      }
    }

    const anyFailed = failedDetails.length > 0;
    let dlqEscalated = false;
    let dlqReason: string | undefined;
    if (anyFailed && onEscalateDlq) {
      dlqReason = `${DurableWorkflowStatus.DEAD_LETTER}: Saga compensation failed for ${workflowId} (${triggerReason}): ${failedDetails.join('; ')}`;
      await onEscalateDlq(dlqReason);
      dlqEscalated = true;
    }

    return {
      workflowId,
      tenantId,
      phaseStatus: anyFailed ? 'COMPENSATION_FAILED' : 'COMPENSATED',
      triggerReason,
      dlqEscalated,
      dlqReason,
      records,
    };
  }
}
