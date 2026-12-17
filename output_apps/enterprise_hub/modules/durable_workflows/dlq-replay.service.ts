import { ForbiddenException, Injectable } from '@nestjs/common';
import { TenantScope } from '../access/services/tenant-scope';
import { DurableWorkflowRecord, DurableWorkflowStatus } from './durable-workflow.types';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';

export const DEFAULT_DLQ_REPLAY_BATCH_LIMIT = 25;
export const MAX_DLQ_REPLAY_BATCH_LIMIT = 100;
export const DEFAULT_DLQ_ADDITIONAL_ATTEMPTS = 3;
export const MAX_DLQ_ADDITIONAL_ATTEMPTS = 20;

export type DlqBatchFilter = {
  tenantId: string;
  /** Authenticated caller tenant ID (mandatory to prevent cross-tenant DLQ replay). */
  callerTenantId: string;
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
  constructor(
    private readonly repository: DurableWorkflowsRepository,
    private readonly tenantScope: TenantScope,
  ) {}

  async replayBatch(filter: DlqBatchFilter): Promise<DlqBatchReplayReport> {
    // Mandatory callerTenantId check: reject missing, empty, or mismatched caller tenant IDs.
    const callerTenantId = typeof filter.callerTenantId === 'string' ? filter.callerTenantId.trim() : '';
    if (!callerTenantId || callerTenantId !== filter.tenantId) {
      throw new ForbiddenException('Tenant mismatch or missing callerTenantId for batch DLQ replay');
    }
    const dryRun = filter.dryRun ?? true;
    const limit = Math.max(1, Math.min(MAX_DLQ_REPLAY_BATCH_LIMIT, filter.batchLimit ?? DEFAULT_DLQ_REPLAY_BATCH_LIMIT));
    const additionalAttempts = Math.max(
      1,
      Math.min(MAX_DLQ_ADDITIONAL_ATTEMPTS, filter.additionalAttempts ?? DEFAULT_DLQ_ADDITIONAL_ATTEMPTS),
    );
    const now = new Date();

    return this.tenantScope.run(filter.tenantId, async (manager) => {
      const dlqRows: DurableWorkflowRecord[] = await this.repository.listDeadLetters(
        filter.tenantId,
        {
          workflowName: filter.workflowType,
          limit,
        },
        manager,
      );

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
        const updated = await this.repository.requeueDeadLetter(
          filter.tenantId,
          row.id,
          additionalAttempts,
          now,
          manager,
        );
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
    });
  }
}
