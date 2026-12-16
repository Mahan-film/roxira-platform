import { DurableWorkflowsRepository, safeJsonStringify } from './repositories/durable-workflows.repository';
import { EmitWorkflowEventDto } from './dto/durable-workflows-admin.dto';
import { TenantScope } from '../access/services/tenant-scope';
import { DataSource, EntityManager } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { ConflictException } from '@nestjs/common';
import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DurableWorkflowsAdminController } from './controllers/durable-workflows-admin.controller';
import { DurableWorkflowStatus } from './durable-workflow.types';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const WF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('DurableWorkflowsAdminController (Wave 4 — Multi-Tenant Admin API)', () => {
  it('refuses requests without verified tenant context (fail-closed)', async () => {
    const engine = {} as unknown as DurableWorkflowEngine;
    const ctrl = new DurableWorkflowsAdminController(engine);
    expect(() => ctrl.listDeadLetters({}, {})).toThrow(ForbiddenException);
    await expect(ctrl.getWorkflowSteps({}, WF_ID)).rejects.toThrow(ForbiddenException);
    await expect(ctrl.cancelWorkflow({}, WF_ID, { reason: 'ops' })).rejects.toThrow(ForbiddenException);
  });

  it('delegates DLQ listing, step inspection, replay, cancel and event emission under verified tenantId', async () => {
    const calls: string[] = [];
    const engine = {
      listDeadLetters: async (tenantId: string) => {
        calls.push(`list:${tenantId}`);
        return [{ id: WF_ID, tenantId, status: DurableWorkflowStatus.DEAD_LETTER }];
      },
      getWorkflow: async (tenantId: string, id: string) => {
        calls.push(`get:${tenantId}:${id}`);
        return id === WF_ID ? { id, tenantId, status: DurableWorkflowStatus.WAITING_EVENT } : null;
      },
      listWorkflowSteps: async (tenantId: string, id: string) => {
        calls.push(`steps:${tenantId}:${id}`);
        return [{ id: 's1', tenantId, workflowId: id, stepKey: 'prepare', stepIndex: 0 }];
      },
      replayDeadLetter: async (tenantId: string, id: string) => {
        calls.push(`replay:${tenantId}:${id}`);
        return { workflowId: id, status: DurableWorkflowStatus.COMPLETED, output: { ok: true }, replayed: false, stepsExecuted: 1, stepsReplayed: 1 };
      },
      cancelWorkflow: async (tenantId: string, id: string, reason: string) => {
        calls.push(`cancel:${tenantId}:${id}:${reason}`);
        return { id, tenantId, status: DurableWorkflowStatus.CANCELLED };
      },
      emitWorkflowEvent: async (tenantId: string, id: string, eventKey: string, payload: unknown) => {
        calls.push(`emit:${tenantId}:${id}:${eventKey}`);
        return { eventId: 'e1', workflowId: id, eventKey, delivered: true, resumed: true, payload };
      },
    } as unknown as DurableWorkflowEngine;

    const ctrl = new DurableWorkflowsAdminController(engine);
    const req = { access: { tenantId: TENANT_A } };

    const dlq = await ctrl.listDeadLetters(req, { limit: 10 });
    expect(dlq).toHaveLength(1);

    const detail = await ctrl.getWorkflowSteps(req, WF_ID);
    expect(detail.steps).toHaveLength(1);

    await expect(ctrl.getWorkflowSteps(req, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).rejects.toThrow(NotFoundException);

    const replayed = await ctrl.replayDeadLetter(req, WF_ID, { additionalAttempts: 2 });
    expect(replayed.status).toBe(DurableWorkflowStatus.COMPLETED);

    const cancelled = await ctrl.cancelWorkflow(req, WF_ID, { reason: 'duplicate invoice' });
    expect(cancelled.status).toBe(DurableWorkflowStatus.CANCELLED);

    const emitted = await ctrl.emitEvent(req, WF_ID, {
      eventKey: 'moadian_webhook',
      payload: { receiptCode: 'R-900' },
      autoResume: true,
    });
    expect(emitted.delivered).toBe(true);
    expect(calls).toEqual([
      `list:${TENANT_A}`,
      `get:${TENANT_A}:${WF_ID}`,
      `steps:${TENANT_A}:${WF_ID}`,
      `get:${TENANT_A}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
      `replay:${TENANT_A}:${WF_ID}`,
      `cancel:${TENANT_A}:${WF_ID}:duplicate invoice`,
      `emit:${TENANT_A}:${WF_ID}:moadian_webhook`,
    ]);
  });
  it('safely serializes BigInt payloads, enforces Rule 18 ConflictException on conflicting eventKey, and transforms string "false" in EmitWorkflowEventDto', async () => {
    expect(JSON.parse(safeJsonStringify({ amountMinor: BigInt('1250000'), nested: { fee: BigInt('50') } }))).toEqual({
      amountMinor: '1250000',
      nested: { fee: '50' },
    });

    const dtoFalse = plainToInstance(EmitWorkflowEventDto, {
      eventKey: 'evt_1',
      payload: {},
      autoResume: 'false',
    });
    expect(dtoFalse.autoResume).toBe(false);
    const dtoTrue = plainToInstance(EmitWorkflowEventDto, {
      eventKey: 'evt_1',
      payload: {},
      autoResume: 'true',
    });
    expect(dtoTrue.autoResume).toBe(true);

    const events: Array<Record<string, unknown>> = [];
    const ds = {
      transaction: async <T>(cb: (m: EntityManager) => Promise<T>): Promise<T> => {
        const m = {
          queryRunner: { data: {} },
          query: async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
            const q = sql.replace(/\s+/g, ' ').trim();
            if (q.startsWith("SELECT set_config('app.tenant_id'")) return [{ set_config: params[0] }];
            if (q.startsWith('INSERT INTO durable_workflow_events')) {
              const [id, tid, wfId, evKey, payloadStr, nowIso] = params as [
                string, string, string, string, string, string,
              ];
              const dup = events.find(
                (e) => e.tenant_id === tid && e.workflow_id === wfId && e.event_key === evKey,
              );
              if (dup) return [];
              const row: Record<string, unknown> = {
                id,
                tenant_id: tid,
                workflow_id: wfId,
                event_key: evKey,
                payload_json: JSON.parse(payloadStr),
                consumed_at: null,
                created_at: nowIso,
              };
              events.push(row);
              return [{ ...row }];
            }
            if (q.startsWith('SELECT') && q.includes('FROM durable_workflow_events') && q.includes('event_key = $3')) {
              const [tid, wfId, evKey] = params as [string, string, string];
              return events
                .filter((e) => e.tenant_id === tid && e.workflow_id === wfId && e.event_key === evKey)
                .slice(0, 1)
                .map((e) => ({ ...e }));
            }
            throw new Error(`Unexpected SQL in inline event spec harness: ${q}`);
          },
        } as unknown as EntityManager;
        return cb(m);
      },
    };
    const repo = new DurableWorkflowsRepository(new TenantScope(ds as unknown as DataSource));

    const t0 = new Date('2026-12-15T10:00:00Z');
    const wfId = '22222222-2222-4222-8222-222222222222';
    const first = await repo.recordWorkflowEvent(
      TENANT_A,
      wfId,
      'invoice.paid',
      { amountMinor: BigInt('900000'), currency: 'IRR' },
      t0,
    );
    expect(first.payloadJson).toEqual({ amountMinor: '900000', currency: 'IRR' });

    const same = await repo.recordWorkflowEvent(
      TENANT_A,
      wfId,
      'invoice.paid',
      { currency: 'IRR', amountMinor: BigInt('900000') },
      t0,
    );
    expect(same.id).toBe(first.id);

    await expect(
      repo.recordWorkflowEvent(
        TENANT_A,
        wfId,
        'invoice.paid',
        { amountMinor: BigInt('999999'), currency: 'IRR' },
        t0,
      ),
    ).rejects.toThrow(ConflictException);
  });
});
