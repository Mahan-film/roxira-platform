/**
 * Real PostgreSQL 17 integration test for DurableWorkflowEngine (Wave 3) under `roxira_app`
 * (`NOSUPERUSER NOBYPASSRLS`, FORCE ROW LEVEL SECURITY).
 *
 * Verifies durable sleep (`SLEEPING` + `wakeup_at`), Dead-Letter Queue (`DEAD_LETTER`) +
 * multi-tenant replay isolation, and exact Moadian/XRechnung/BullMQ bridges on Postgres 17.
 */
import 'reflect-metadata';
import {
  createTestDatabase,
  describePg,
  TEST_T1,
  TEST_T2,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import {
  createHeavyQueueDurableBridge,
  createMoadianEnterpriseBridge,
  createXRechnungEnterpriseBridge,
} from './adapters/enterprise-bridges';
import {
  DurableStepContext,
  DurableWorkflowStatus,
  NonRetryableWorkflowError,
} from './durable-workflow.types';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';

describePg('DurableWorkflowEngine Wave 3 on real PostgreSQL 17 (roxira_app FORCE RLS)', () => {
  let testDb: TestDatabaseContext;
  let repo: DurableWorkflowsRepository;
  let engine: DurableWorkflowEngine;

  beforeAll(async () => {
    testDb = await createTestDatabase('durable_wf_w3');
    repo = new DurableWorkflowsRepository(testDb.scope);
    engine = new DurableWorkflowEngine(repo);
  }, 60_000);

  afterAll(async () => {
    if (testDb) {
      await testDb.cleanup();
    }
  }, 30_000);

  it('persists durable sleep wakeup_at and resumes Moadian bridge without re-sending', async () => {
    let sendCalls = 0;
    let pollCalls = 0;
    const runMoadian = createMoadianEnterpriseBridge(engine, {
      processSend: async () => {
        sendCalls += 1;
        return 'poll';
      },
      processPoll: async () => {
        pollCalls += 1;
        return 'done';
      },
    });

    const t0 = new Date('2026-12-15T10:00:00Z');
    const r1 = await runMoadian(
      TEST_T1,
      { submissionId: 'PG-SUB-1', grossDecimalAmount: '999999999999.99', pollDelayMs: 60_000, maxPolls: 2 },
      { now: () => t0 },
    );
    expect(r1.status).toBe(DurableWorkflowStatus.SLEEPING);
    expect(sendCalls).toBe(1);
    expect(pollCalls).toBe(0);

    // Recovery before wakeup does nothing
    const early = await engine.recoverStaleWorkflows(TEST_T1, { now: () => new Date('2026-12-15T10:00:30Z') });
    expect(early.scanned).toBe(0);

    // Recovery after wakeup runs poll and completes without repeating processSend
    const after = await engine.recoverStaleWorkflows(TEST_T1, { now: () => new Date('2026-12-15T10:01:05Z') });
    expect(after.recovered).toBe(1);
    expect(sendCalls).toBe(1);
    expect(pollCalls).toBe(1);

    const saved = await repo.findWorkflowById(TEST_T1, r1.workflowId);
    expect(saved?.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(saved?.outputJson).toMatchObject({
      submissionId: 'PG-SUB-1',
      grossDecimalNormalized: '999999999999.99',
      finalOutcome: 'done',
    });
  });

  it('enforces FORCE RLS on Dead-Letter listing and replay between TEST_T1 and TEST_T2', async () => {
    let fail = true;
    const handler = async (ctx: DurableStepContext) => {
      await ctx.step('step_once', async () => 'cached');
      return ctx.step('step_flaky', async () => {
        if (fail) throw new NonRetryableWorkflowError('invalid tax certificate');
        return { ok: true };
      });
    };
    engine.registerWorkflow('pg.dlq.test', handler);

    await expect(
      engine.startOrResume(TEST_T1, 'pg.dlq.test', 'dlq-pg-1', {}, handler),
    ).rejects.toThrow('invalid tax certificate');

    const t1Dlq = await engine.listDeadLetters(TEST_T1);
    const t2Dlq = await engine.listDeadLetters(TEST_T2);
    expect(t1Dlq).toHaveLength(1);
    expect(t2Dlq).toEqual([]);

    // Unbound roxira_app query must return 0 rows under FORCE RLS
    const unbound = await testDb.app.query(`SELECT id FROM "durable_workflows" WHERE id = $1`, [t1Dlq[0].id]);
    expect(unbound).toEqual([]);

    // Cross-tenant replay is refused
    await expect(engine.replayDeadLetter(TEST_T2, t1Dlq[0].id)).rejects.toThrow('not found');

    // Authorized tenant replay succeeds and replays step_once from checkpoint
    fail = false;
    const replayed = await engine.replayDeadLetter<{ ok: boolean }>(TEST_T1, t1Dlq[0].id);
    expect(replayed.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(replayed.stepsReplayed).toBe(1);
    expect(replayed.output).toEqual({ ok: true });
    expect(await engine.listDeadLetters(TEST_T1)).toEqual([]);
  });

  it('runs XRechnung minor-unit bridge and paced heavy BullMQ bridge on Postgres 17', async () => {
    const runXRechnung = createXRechnungEnterpriseBridge(engine, {
      buildUblDocument: async (args) => ({ xmlHash: `pg-${args.grossTotalDecimal}`, xml: '<Invoice/>' }),
      validateProfile: async () => ({ valid: true, profile: 'XRechnung-3.0.2' }),
      transmitPeppol: async (args) => ({ transmissionId: `tx-${args.xmlHash}` }),
    });
    const xr = await runXRechnung(TEST_T2, {
      invoiceId: 'DE-PG-99',
      leitwegId: '991-00000-01',
      currencyCode: 'EUR',
      lineNetAmounts: ['50.00', '25.50'],
      lineVatAmounts: ['9.50', '4.85'],
    });
    expect(xr.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(xr.output?.grossTotalDecimal).toBe('89.85');

    const chunks: number[] = [];
    const runHeavy = createHeavyQueueDurableBridge(engine, async ({ chunkIndex, recordIds }) => {
      chunks.push(chunkIndex);
      return { processed: recordIds.length };
    });
    const t0 = new Date('2026-12-15T11:00:00Z');
    const h1 = await runHeavy(
      TEST_T2,
      { queueName: 'package-import', jobKey: 'PG-H1', recordIds: ['1', '2', '3'], chunkSize: 2, paceDelayMs: 2000 },
      { now: () => t0 },
    );
    expect(h1.status).toBe(DurableWorkflowStatus.SLEEPING);
    const rec = await engine.recoverStaleWorkflows(TEST_T2, { now: () => new Date('2026-12-15T11:00:05Z') });
    expect(rec.recovered).toBe(1);
    expect(chunks).toEqual([0, 1]);
  });

  it('suspends on ctx.waitForEvent, resumes via emitWorkflowEvent without re-running prior steps, and enforces FORCE RLS on events', async () => {
    let initCalls = 0;
    let finalizeCalls = 0;

    const webhookHandler = async (ctx: DurableStepContext, input: { invoiceId: string }) => {
      const init = await ctx.step('submit_payment_request', async () => {
        initCalls += 1;
        return { trackId: `TRK-${input.invoiceId}` };
      });
      const callback = await ctx.waitForEvent<{ refCode: string; status: string }>(
        'zibal_callback',
        60_000,
      );
      return ctx.step('finalize_settlement', async () => {
        finalizeCalls += 1;
        return { trackId: init.trackId, refCode: callback.refCode, status: callback.status };
      });
    };

    engine.registerWorkflow('pg.webhook.payment', webhookHandler);

    const t0 = new Date('2026-12-15T12:00:00Z');
    const r1 = await engine.startOrResume(
      TEST_T1,
      'pg.webhook.payment',
      'pay-pg-1',
      { invoiceId: 'INV-77' },
      webhookHandler,
      { now: () => t0 },
    );
    expect(r1.status).toBe(DurableWorkflowStatus.WAITING_EVENT);
    expect(r1.waitingEventKey).toBe('zibal_callback');
    expect(initCalls).toBe(1);
    expect(finalizeCalls).toBe(0);

    // Cross-tenant event delivery from TEST_T2 must be refused by FORCE RLS
    await expect(
      engine.emitWorkflowEvent(TEST_T2, r1.workflowId, 'zibal_callback', { refCode: 'EVIL', status: 'PAID' }),
    ).rejects.toThrow('not found');

    // Unbound direct query on durable_workflow_events under roxira_app returns 0 rows
    const emitted = await engine.emitWorkflowEvent<{ trackId: string; refCode: string; status: string }>(
      TEST_T1,
      r1.workflowId,
      'zibal_callback',
      { refCode: 'ZBL-9001', status: 'PAID' },
      { now: () => new Date('2026-12-15T12:00:15Z') },
    );
    expect(emitted.delivered).toBe(true);
    expect(emitted.resumed).toBe(true);
    expect(emitted.result?.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(emitted.result?.output).toEqual({
      trackId: 'TRK-INV-77',
      refCode: 'ZBL-9001',
      status: 'PAID',
    });
    // submit_payment_request was NOT executed a second time!
    expect(initCalls).toBe(1);
    expect(finalizeCalls).toBe(1);

    const unboundEvents = await testDb.app.query(
      `SELECT id FROM "durable_workflow_events" WHERE workflow_id = $1`,
      [r1.workflowId],
    );
    expect(unboundEvents).toEqual([]);
  });

  it('dead-letters a waiting workflow when waitForEvent timeout expires during recovery', async () => {
    const timeoutHandler = async (ctx: DurableStepContext) => {
      return ctx.waitForEvent('never_arrives', 10_000);
    };
    engine.registerWorkflow('pg.webhook.timeout', timeoutHandler);

    const t0 = new Date('2026-12-15T13:00:00Z');
    const r1 = await engine.startOrResume(
      TEST_T1,
      'pg.webhook.timeout',
      'timeout-pg-1',
      {},
      timeoutHandler,
      { now: () => t0 },
    );
    expect(r1.status).toBe(DurableWorkflowStatus.WAITING_EVENT);

    // Before timeout: recovery does nothing
    const early = await engine.recoverStaleWorkflows(TEST_T1, { now: () => new Date('2026-12-15T13:00:05Z') });
    expect(early.scanned).toBe(0);

    // After timeout: moves cleanly to DEAD_LETTER
    const late = await engine.recoverStaleWorkflows(TEST_T1, { now: () => new Date('2026-12-15T13:00:20Z') });
    expect(late.deadLettered).toBe(1);
    const saved = await repo.findWorkflowById(TEST_T1, r1.workflowId);
    expect(saved?.status).toBe(DurableWorkflowStatus.DEAD_LETTER);
    expect(saved?.deadLetterReason).toContain('Timed out waiting for durable workflow event');
  });
});
