import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import {
  DeadLetterListOptions,
  DurableStepStatus,
  DurableWorkflowRecord,
  DurableWorkflowStatus,
  DurableWorkflowStepRecord,
} from '../durable-workflow.types';

interface RawWorkflowRow {
  id: string;
  tenant_id: string;
  workflow_name: string;
  idempotency_key: string;
  status: DurableWorkflowStatus;
  input_json: Record<string, unknown>;
  output_json: unknown | null;
  error_message: string | null;
  attempt_count: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  wakeup_at: Date | string | null;
  dead_lettered_at: Date | string | null;
  dead_letter_reason: string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawStepRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  step_key: string;
  step_index: number;
  status: DurableStepStatus;
  output_json: unknown | null;
  error_message: string | null;
  attempt_count: number;
  started_at: Date | string;
  completed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const WF_COLUMNS = `id, tenant_id, workflow_name, idempotency_key, status, input_json,
  output_json, error_message, attempt_count, max_attempts,
  lease_owner, lease_expires_at, wakeup_at, dead_lettered_at, dead_letter_reason,
  started_at, completed_at, created_at, updated_at`;

const STEP_COLUMNS = `id, tenant_id, workflow_id, step_key, step_index, status,
  output_json, error_message, attempt_count, started_at, completed_at, created_at, updated_at`;

function extractRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  // TypeORM PostgresQueryRunner returns [rows, affectedCount] for UPDATE ... RETURNING
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(value);
}

function mapWorkflow(row: RawWorkflowRow): DurableWorkflowRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workflowName: row.workflow_name,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    inputJson: row.input_json ?? {},
    outputJson: row.output_json ?? null,
    errorMessage: row.error_message ?? null,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: toDate(row.lease_expires_at),
    wakeupAt: toDate(row.wakeup_at),
    deadLetteredAt: toDate(row.dead_lettered_at),
    deadLetterReason: row.dead_letter_reason ?? null,
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    createdAt: toDate(row.created_at) ?? new Date(0),
    updatedAt: toDate(row.updated_at) ?? new Date(0),
  };
}

function mapStep(row: RawStepRow): DurableWorkflowStepRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workflowId: row.workflow_id,
    stepKey: row.step_key,
    stepIndex: row.step_index,
    status: row.status,
    outputJson: row.output_json ?? null,
    errorMessage: row.error_message ?? null,
    attemptCount: row.attempt_count,
    startedAt: toDate(row.started_at) ?? new Date(0),
    completedAt: toDate(row.completed_at),
    createdAt: toDate(row.created_at) ?? new Date(0),
    updatedAt: toDate(row.updated_at) ?? new Date(0),
  };
}

@Injectable()
export class DurableWorkflowsRepository {
  constructor(private readonly tenantScope: TenantScope) {}

  async createOrGetWorkflow(
    tenantId: string,
    params: {
      workflowName: string;
      idempotencyKey: string;
      inputJson: Record<string, unknown>;
      maxAttempts: number;
      now: Date;
    },
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      const id = randomUUID();
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      await m.query(
        `INSERT INTO durable_workflows (
           id, tenant_id, workflow_name, idempotency_key, status, input_json,
           output_json, error_message, attempt_count, max_attempts,
           lease_owner, lease_expires_at, wakeup_at, dead_lettered_at, dead_letter_reason,
           started_at, completed_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'PENDING', $5::jsonb,
           NULL, NULL, 0, $6,
           NULL, NULL, NULL, NULL, NULL,
           NULL, NULL, $7, $7
         )
         ON CONFLICT (tenant_id, workflow_name, idempotency_key) DO NOTHING`,
        [
          id,
          tenantId,
          params.workflowName,
          params.idempotencyKey,
          JSON.stringify(params.inputJson ?? {}),
          params.maxAttempts,
          params.now.toISOString(),
        ],
      );

      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `SELECT ${WF_COLUMNS}
           FROM durable_workflows
           WHERE tenant_id = $1 AND workflow_name = $2 AND idempotency_key = $3
           LIMIT 1`,
          [tenantId, params.workflowName, params.idempotencyKey],
        ),
      );

      if (!rows.length) {
        throw new Error('Failed to create or load durable workflow');
      }
      return mapWorkflow(rows[0]);
    });
  }

  async findWorkflowById(
    tenantId: string,
    workflowId: string,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `SELECT ${WF_COLUMNS}
           FROM durable_workflows
           WHERE tenant_id = $1 AND id = $2
           LIMIT 1`,
          [tenantId, workflowId],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async claimWorkflowLease(
    tenantId: string,
    workflowId: string,
    leaseOwner: string,
    leaseExpiresAt: Date,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'RUNNING',
               attempt_count = CASE WHEN status = 'SLEEPING' THEN attempt_count ELSE attempt_count + 1 END,
               lease_owner = $3,
               lease_expires_at = $4,
               wakeup_at = NULL,
               started_at = COALESCE(started_at, $5),
               updated_at = $5
           WHERE tenant_id = $1
             AND id = $2
             AND (
               (status IN ('PENDING', 'RUNNING', 'FAILED')
                 AND (lease_expires_at IS NULL OR lease_expires_at <= $5 OR lease_owner = $3)
                 AND attempt_count < max_attempts)
               OR (status = 'SLEEPING' AND (wakeup_at IS NULL OR wakeup_at <= $5))
             )
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, leaseOwner, leaseExpiresAt.toISOString(), now.toISOString()],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async markWorkflowSleeping(
    tenantId: string,
    workflowId: string,
    wakeupAt: Date,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'SLEEPING',
               wakeup_at = $3,
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, wakeupAt.toISOString(), now.toISOString()],
        ),
      );
      if (!rows.length) {
        throw new Error(`Workflow not found while marking sleeping: ${workflowId}`);
      }
      return mapWorkflow(rows[0]);
    });
  }

  async markWorkflowCompleted(
    tenantId: string,
    workflowId: string,
    outputJson: unknown,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'COMPLETED',
               output_json = $3::jsonb,
               error_message = NULL,
               lease_owner = NULL,
               lease_expires_at = NULL,
               wakeup_at = NULL,
               completed_at = $4,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, JSON.stringify(outputJson ?? null), now.toISOString()],
        ),
      );
      if (!rows.length) {
        throw new Error(`Workflow not found while completing: ${workflowId}`);
      }
      return mapWorkflow(rows[0]);
    });
  }

  async markWorkflowFailed(
    tenantId: string,
    workflowId: string,
    errorMessage: string,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'FAILED',
               error_message = $3,
               lease_owner = NULL,
               lease_expires_at = NULL,
               wakeup_at = NULL,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, errorMessage, now.toISOString()],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async markWorkflowDeadLetter(
    tenantId: string,
    workflowId: string,
    reason: string,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'DEAD_LETTER',
               error_message = $3,
               dead_letter_reason = $3,
               dead_lettered_at = $4,
               lease_owner = NULL,
               lease_expires_at = NULL,
               wakeup_at = NULL,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, reason, now.toISOString()],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async requeueDeadLetter(
    tenantId: string,
    workflowId: string,
    additionalAttempts: number,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'PENDING',
               max_attempts = GREATEST(max_attempts, attempt_count) + $3,
               dead_lettered_at = NULL,
               dead_letter_reason = NULL,
               error_message = NULL,
               lease_owner = NULL,
               lease_expires_at = NULL,
               wakeup_at = NULL,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2 AND status = 'DEAD_LETTER'
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, Math.max(1, additionalAttempts), now.toISOString()],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async listDeadLetters(
    tenantId: string,
    options: DeadLetterListOptions = {},
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    return this.tenantScope.within(tenantId, manager, async (m) => {
      if (options.workflowName) {
        // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
        const rows = extractRows<RawWorkflowRow>(
          await m.query(
            `SELECT ${WF_COLUMNS}
             FROM durable_workflows
             WHERE tenant_id = $1 AND status = 'DEAD_LETTER' AND workflow_name = $2
             ORDER BY dead_lettered_at DESC NULLS LAST, updated_at DESC
             LIMIT $3`,
            [tenantId, options.workflowName, limit],
          ),
        );
        return rows.map(mapWorkflow);
      }
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `SELECT ${WF_COLUMNS}
           FROM durable_workflows
           WHERE tenant_id = $1 AND status = 'DEAD_LETTER'
           ORDER BY dead_lettered_at DESC NULLS LAST, updated_at DESC
           LIMIT $2`,
          [tenantId, limit],
        ),
      );
      return rows.map(mapWorkflow);
    });
  }

  async cancelWorkflow(
    tenantId: string,
    workflowId: string,
    reason: string,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `UPDATE durable_workflows
           SET status = 'CANCELLED',
               error_message = $3,
               lease_owner = NULL,
               lease_expires_at = NULL,
               wakeup_at = NULL,
               updated_at = $4
           WHERE tenant_id = $1 AND id = $2 AND status NOT IN ('COMPLETED', 'CANCELLED')
           RETURNING ${WF_COLUMNS}`,
          [tenantId, workflowId, reason, now.toISOString()],
        ),
      );
      return rows.length ? mapWorkflow(rows[0]) : null;
    });
  }

  async findRecoverableWorkflows(
    tenantId: string,
    now: Date,
    limit: number,
    manager?: EntityManager,
  ): Promise<DurableWorkflowRecord[]> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawWorkflowRow>(
        await m.query(
          `SELECT ${WF_COLUMNS}
           FROM durable_workflows
           WHERE tenant_id = $1
             AND (
               (status IN ('PENDING', 'FAILED') AND attempt_count < max_attempts)
               OR (status = 'RUNNING' AND attempt_count < max_attempts AND lease_expires_at IS NOT NULL AND lease_expires_at <= $2)
               OR (status = 'SLEEPING' AND (wakeup_at IS NULL OR wakeup_at <= $2))
             )
           ORDER BY COALESCE(wakeup_at, created_at) ASC
           LIMIT $3`,
          [tenantId, now.toISOString(), limit],
        ),
      );
      return rows.map(mapWorkflow);
    });
  }

  async findStep(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    manager?: EntityManager,
  ): Promise<DurableWorkflowStepRecord | null> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawStepRow>(
        await m.query(
          `SELECT ${STEP_COLUMNS}
           FROM durable_workflow_steps
           WHERE tenant_id = $1 AND workflow_id = $2 AND step_key = $3
           LIMIT 1`,
          [tenantId, workflowId, stepKey],
        ),
      );
      return rows.length ? mapStep(rows[0]) : null;
    });
  }

  async recordStepStart(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    stepIndex: number,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowStepRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      const id = randomUUID();
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawStepRow>(
        await m.query(
          `INSERT INTO durable_workflow_steps (
             id, tenant_id, workflow_id, step_key, step_index, status,
             output_json, error_message, attempt_count, started_at, completed_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'RUNNING',
             NULL, NULL, 1, $6, NULL, $6, $6
           )
           ON CONFLICT (tenant_id, workflow_id, step_key) DO UPDATE
           SET status = 'RUNNING',
               attempt_count = durable_workflow_steps.attempt_count + 1,
               error_message = NULL,
               updated_at = $6
           RETURNING ${STEP_COLUMNS}`,
          [id, tenantId, workflowId, stepKey, stepIndex, now.toISOString()],
        ),
      );
      return mapStep(rows[0]);
    });
  }

  async recordStepSuccess(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    stepIndex: number,
    outputJson: unknown,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowStepRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      const id = randomUUID();
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawStepRow>(
        await m.query(
          `INSERT INTO durable_workflow_steps (
             id, tenant_id, workflow_id, step_key, step_index, status,
             output_json, error_message, attempt_count, started_at, completed_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'COMPLETED',
             $6::jsonb, NULL, 1, $7, $7, $7, $7
           )
           ON CONFLICT (tenant_id, workflow_id, step_key) DO UPDATE
           SET status = 'COMPLETED',
               output_json = $6::jsonb,
               error_message = NULL,
               completed_at = $7,
               updated_at = $7
           RETURNING ${STEP_COLUMNS}`,
          [id, tenantId, workflowId, stepKey, stepIndex, JSON.stringify(outputJson ?? null), now.toISOString()],
        ),
      );
      return mapStep(rows[0]);
    });
  }

  async recordStepFailure(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    stepIndex: number,
    errorMessage: string,
    now: Date,
    manager?: EntityManager,
  ): Promise<DurableWorkflowStepRecord> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      const id = randomUUID();
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawStepRow>(
        await m.query(
          `INSERT INTO durable_workflow_steps (
             id, tenant_id, workflow_id, step_key, step_index, status,
             output_json, error_message, attempt_count, started_at, completed_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'FAILED',
             NULL, $6, 1, $7, NULL, $7, $7
           )
           ON CONFLICT (tenant_id, workflow_id, step_key) DO UPDATE
           SET status = 'FAILED',
               error_message = $6,
               updated_at = $7
           RETURNING ${STEP_COLUMNS}`,
          [id, tenantId, workflowId, stepKey, stepIndex, errorMessage, now.toISOString()],
        ),
      );
      return mapStep(rows[0]);
    });
  }

  async listSteps(
    tenantId: string,
    workflowId: string,
    manager?: EntityManager,
  ): Promise<DurableWorkflowStepRecord[]> {
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = extractRows<RawStepRow>(
        await m.query(
          `SELECT ${STEP_COLUMNS}
           FROM durable_workflow_steps
           WHERE tenant_id = $1 AND workflow_id = $2
           ORDER BY step_index ASC, created_at ASC`,
          [tenantId, workflowId],
        ),
      );
      return rows.map(mapStep);
    });
  }
}
