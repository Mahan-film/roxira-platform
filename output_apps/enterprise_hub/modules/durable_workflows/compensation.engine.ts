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

/** Implementations writing to tenant-scoped tables must enforce RLS via TenantScope (app.tenant_id). */
export type CompensationPersistenceStore = {
  saveRegistered: (rec: PersistedCompensationRecord) => Promise<void>;
  markStatus: (
    tenantId: string,
    workflowId: string,
    stepKey: string,
    status: 'COMPENSATED' | 'COMPENSATION_FAILED',
    errorMessage?: string,
  ) => Promise<void>;
  loadForWorkflow: (tenantId: string, workflowId: string) => Promise<PersistedCompensationRecord[]>;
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

export class SagaCompensationEngine {
  private readonly entries: RegisteredCompensation[] = [];
  private readonly compensatedKeys = new Set<string>();
  private readonly fallbackHandlers = new Map<string, () => Promise<void>>();
  private readonly store?: CompensationPersistenceStore;
  private seq = 0;

  constructor(store?: CompensationPersistenceStore) {
    this.store = store;
  }

  register(stepKey: string, compensate: () => Promise<void>, metadata?: Record<string, unknown>): void {
    this.fallbackHandlers.set(stepKey, compensate);
    this.entries.push({ stepKey, order: this.seq++, compensate, metadata });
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
    this.entries.push({ stepKey, order, compensate, metadata });
    if (this.store) {
      await this.store.saveRegistered({ workflowId, tenantId, stepKey, order, status: 'REGISTERED' });
    }
  }

  listRegistered(): ReadonlyArray<RegisteredCompensation> {
    return [...this.entries];
  }

  async rollbackAll(
    tenantId: string,
    workflowId: string,
    triggerReason: string,
    onEscalateDlq?: (reason: string) => Promise<void>,
  ): Promise<CompensationReport> {
    if (this.store) {
      const prior = await this.store.loadForWorkflow(tenantId, workflowId);
      for (const p of prior) {
        if (p.status === 'COMPENSATED') {
          this.compensatedKeys.add(p.stepKey);
        } else if (!this.entries.some((e) => e.stepKey === p.stepKey)) {
          const handler = this.fallbackHandlers.get(p.stepKey);
          if (handler) {
            this.entries.push({ stepKey: p.stepKey, order: p.order, compensate: handler });
          }
        }
      }
    }
    if (this.entries.length === 0) {
      return { workflowId, tenantId, phaseStatus: 'NONE', triggerReason, dlqEscalated: false, records: [] };
    }
    const records: CompensationExecutionRecord[] = [];
    const failedDetails: string[] = [];
    const reversed = [...this.entries].sort((a, b) => b.order - a.order);

    for (const item of reversed) {
      if (this.compensatedKeys.has(item.stepKey)) {
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATED' });
        continue;
      }
      try {
        await item.compensate();
        this.compensatedKeys.add(item.stepKey);
        if (this.store) await this.store.markStatus(tenantId, workflowId, item.stepKey, 'COMPENSATED');
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATED' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failedDetails.push(`${item.stepKey}: ${msg}`);
        if (this.store) await this.store.markStatus(tenantId, workflowId, item.stepKey, 'COMPENSATION_FAILED', msg);
        records.push({ stepKey: item.stepKey, order: item.order, status: 'COMPENSATION_FAILED', errorMessage: msg });
      }
    }

    const anyFailed = failedDetails.length > 0;
    let dlqEscalated = false;
    let dlqReason: string | undefined;
    if (anyFailed && onEscalateDlq) {
      dlqReason = `[${DurableWorkflowStatus.DEAD_LETTER}] Saga compensation failed for ${workflowId} (${triggerReason}): ${failedDetails.join('; ')}`;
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
