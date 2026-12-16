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

  it('exposes tenant-scoped read-only queue metrics and keeps scheduler off by default', async () => {
    const { isSchedulerEnabled } = await import('./services/durable-workflow-scheduler.service');
    expect(isSchedulerEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(isSchedulerEnabled({ NODE_ENV: 'test', DURABLE_WORKFLOW_SCHEDULER_ENABLED: '1' })).toBe(false);
    expect(isSchedulerEnabled({ NODE_ENV: 'production', DURABLE_WORKFLOW_SCHEDULER_ENABLED: '1' })).toBe(true);

    const mockMetrics = {
      tenantId: TENANT_A,
      counts: {
        PENDING: 1,
        RUNNING: 0,
        SLEEPING: 2,
        WAITING_EVENT: 1,
        COMPLETED: 5,
        FAILED: 0,
        DEAD_LETTER: 1,
        CANCELLED: 0,
      },
      total: 10,
      activeQueued: 4,
      oldestQueuedAt: new Date('2026-12-15T06:00:00Z'),
      oldestQueuedAgeMs: 60_000,
      dlqRate: 0.1,
      waitingEventRate: 0.1,
      computedAt: new Date('2026-12-15T06:01:00Z'),
    };
    const engine = {
      getQueueMetrics: async (tenantId: string) => ({ ...mockMetrics, tenantId }),
    } as unknown as DurableWorkflowEngine;
    const ctrl = new DurableWorkflowsAdminController(engine);
    expect(() => ctrl.getQueueMetrics({})).toThrow(ForbiddenException);
    const out = await ctrl.getQueueMetrics({ access: { tenantId: TENANT_A } });
    expect(out.tenantId).toBe(TENANT_A);
    expect(out.dlqRate).toBe(0.1);
    expect(out.waitingEventRate).toBe(0.1);
  });
});
