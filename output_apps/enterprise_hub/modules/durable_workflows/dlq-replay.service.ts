import { ForbiddenException, Injectable } from '@nestjs/common';
import { DurableWorkflowRecord, DurableWorkflowStatus } from './durable-workflow.types';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';

export type DlqBatchFilter = {
  tenantId: string;
  callerTenantId?: string;
  workflowType?: string;
  errorCode?: string;
  batchLimit?: number;
  additionalAttempts?: number;
  dryRun?: boolean;
};

export type DlqCandidateDiff = {
  workflowId: string;
  workflowName: string;
  idempotencyKey: string;
  beforeStatus: DurableWorkflowStatus;
  afterStatus: DurableWorkflowStatus;
  errorMessage: string | null;
};

export type DlqBatchReplayReport = {
  tenantId: string;
  dryRun: boolean;
  matchedCount: number;
  requeuedCount: number;
  diffs: DlqCandidateDiff[];
};

@Injectable()
export class DlqBatchReplayService {
  constructor(private readonly repository: DurableWorkflowsRepository) {}

  async replayBatch(filter: DlqBatchFilter): Promise<DlqBatchReplayReport> {
    if (filter.callerTenantId && filter.callerTenantId !== filter.tenantId) {
      throw new ForbiddenException('Tenant mismatch for batch DLQ replay');
    }
    const dryRun = filter.dryRun ?? true;
    const limit = Math.max(1, Math.min(100, filter.batchLimit ?? 25));
    const additionalAttempts = Math.max(1, Math.min(20, filter.additionalAttempts ?? 3));
    const now = new Date();

    const dlqRows: DurableWorkflowRecord[] = await this.repository.listDeadLetters(filter.tenantId, {
      workflowName: filter.workflowType,
      limit,
    });

    const filtered = dlqRows
      .filter((row) => {
        if (filter.workflowType && row.workflowName !== filter.workflowType) return false;
        if (filter.errorCode) {
          const hay = `${row.errorMessage ?? ''} ${row.deadLetterReason ?? ''}`;
          if (!hay.includes(filter.errorCode)) return false;
        }
        return true;
      })
      .slice(0, limit);

    const diffs: DlqCandidateDiff[] = [];
    let requeuedCount = 0;

    for (const row of filtered) {
      if (dryRun) {
        diffs.push({
          workflowId: row.id,
          workflowName: row.workflowName,
          idempotencyKey: row.idempotencyKey,
          beforeStatus: DurableWorkflowStatus.DEAD_LETTER,
          afterStatus: DurableWorkflowStatus.PENDING,
          errorMessage: row.errorMessage,
        });
        continue;
      }
      const updated = await this.repository.requeueDeadLetter(filter.tenantId, row.id, additionalAttempts, now);
      if (updated) {
        requeuedCount += 1;
        diffs.push({
          workflowId: row.id,
          workflowName: row.workflowName,
          idempotencyKey: row.idempotencyKey,
          beforeStatus: DurableWorkflowStatus.DEAD_LETTER,
          afterStatus: updated.status,
          errorMessage: row.errorMessage,
        });
      }
    }

    return { tenantId: filter.tenantId, dryRun, matchedCount: filtered.length, requeuedCount, diffs };
  }
}
