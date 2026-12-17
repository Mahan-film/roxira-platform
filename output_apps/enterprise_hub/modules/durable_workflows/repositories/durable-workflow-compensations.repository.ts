import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import { CompensationPersistenceStore, PersistedCompensationRecord } from '../compensation.engine';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, fieldName: string): void {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new Error(`DurableWorkflowCompensationsRepository requires a valid UUID for ${fieldName}`);
  }
}

type RawCompensationRow = {
  workflow_id: string;
  tenant_id: string;
  step_key: string;
  step_order: number | string;
  status: 'REGISTERED' | 'COMPENSATED' | 'COMPENSATION_FAILED';
  error_message: string | null;
};

/**
 * TenantScope-enforced repository for durable_workflow_compensations (FORCE RLS).
 * Every SQL operation runs inside TenantScope with set_config('app.tenant_id', $1, true).
 */
@Injectable()
export class DurableWorkflowCompensationsRepository implements CompensationPersistenceStore {
  constructor(private readonly tenantScope: TenantScope) {}

  async saveRegistered(rec: PersistedCompensationRecord, manager?: EntityManager): Promise<void> {
    assertUuid(rec.workflowId, 'workflowId');
    await this.tenantScope.within(rec.tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      await m.query(
        `INSERT INTO "durable_workflow_compensations"
           ("tenant_id", "workflow_id", "step_key", "step_order", "status", "error_message")
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT ("tenant_id", "workflow_id", "step_key")
         DO UPDATE SET
           "step_order" = CASE
             WHEN "durable_workflow_compensations"."status" = 'COMPENSATED'
               THEN "durable_workflow_compensations"."step_order"
             ELSE EXCLUDED."step_order"
           END,
           "status" = CASE
             WHEN "durable_workflow_compensations"."status" IN ('COMPENSATED', 'COMPENSATION_FAILED')
               THEN "durable_workflow_compensations"."status"
             ELSE EXCLUDED."status"
           END,
           "error_message" = CASE
             WHEN "durable_workflow_compensations"."status" IN ('COMPENSATED', 'COMPENSATION_FAILED')
               THEN "durable_workflow_compensations"."error_message"
             ELSE EXCLUDED."error_message"
           END,
           "updated_at" = now()`,
        [rec.tenantId, rec.workflowId, rec.stepKey, rec.order, rec.status, rec.errorMessage ?? null],
      );
    });
  }

  async markStatus(
    tenantId: string,
    workflowId: string,
    stepKey: string,
    status: 'COMPENSATED' | 'COMPENSATION_FAILED',
    errorMessage?: string,
    manager?: EntityManager,
  ): Promise<void> {
    assertUuid(workflowId, 'workflowId');
    await this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      await m.query(
        `UPDATE "durable_workflow_compensations"
            SET "status" = $4,
                "error_message" = $5,
                "updated_at" = now()
          WHERE "tenant_id" = $1
            AND "workflow_id" = $2
            AND "step_key" = $3`,
        [tenantId, workflowId, stepKey, status, errorMessage ?? null],
      );
    });
  }

  async loadForWorkflow(
    tenantId: string,
    workflowId: string,
    manager?: EntityManager,
  ): Promise<PersistedCompensationRecord[]> {
    assertUuid(workflowId, 'workflowId');
    return this.tenantScope.within(tenantId, manager, async (m) => {
      // tenant-scope-ok: executed inside TenantScope transaction with set_config('app.tenant_id', $1, true)
      const rows = (await m.query(
        `SELECT "workflow_id", "tenant_id", "step_key", "step_order", "status", "error_message"
           FROM "durable_workflow_compensations"
          WHERE "tenant_id" = $1
            AND "workflow_id" = $2
          ORDER BY "step_order" ASC`,
        [tenantId, workflowId],
      )) as RawCompensationRow[];
      return rows.map((row) => ({
        workflowId: row.workflow_id,
        tenantId: row.tenant_id,
        stepKey: row.step_key,
        order: Number(row.step_order),
        status: row.status,
        errorMessage: row.error_message ?? undefined,
      }));
    });
  }
}
