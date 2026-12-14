/**
 * Real PostgreSQL 17 integration test for DurableWorkflowEngine under `roxira_app`
 * (`NOSUPERUSER NOBYPASSRLS`, FORCE ROW LEVEL SECURITY).
 *
 * Opt-in like all *.pg.spec.ts: skipped unless ROXIRA_TEST_PG_HOST is set.
 * Runs exclusively against an ephemeral test database created by createTestDatabase().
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
  createHeavyQueueBatchRunner,
  createMoadianSubmissionRunner,
  createXRechnungDispatchRunner,
} from './adapters/critical-workflows';
import { DurableWorkflowStatus } from './durable-workflow.types';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';

describePg('DurableWorkflowEngine on real PostgreSQL 17 (roxira_app FORCE RLS)', () => {
  let testDb: TestDatabaseContext;
  let repo: DurableWorkflowsRepository;
  let engine: DurableWorkflowEngine;

  beforeAll(async () => {
    testDb = await createTestDatabase('durable_wf');
    repo = new DurableWorkflowsRepository(testDb.scope);
    engine = new DurableWorkflowEngine(repo);
  }, 60_000);

  afterAll(async () => {
    if (testDb) {
      await testDb.cleanup();
    }
  }, 30_000);

  it('persists checkpoints, recovers crashed Moadian submission without re-running signed/submitted steps', async () => {
    let signCalls = 0;
    let submitCalls = 0;
    let pollCalls = 0;
    let outageAttempts = 3;

    const runMoadian = createMoadianSubmissionRunner(engine, {
      signPayload: async (inp) => {
        signCalls += 1;
        return { signedPacket: `pg-sig:${inp.invoiceId}`, uid: 'uid-pg-1' };
      },
      submitPacket: async () => {
        submitCalls += 1;
        return { referenceNumber: 'PG-REF-1405-01' };
      },
      pollReceipt: async (ref) => {
        pollCalls += 1;
        if (outageAttempts > 0) {
          outageAttempts -= 1;
          throw new Error('simulated Moadian outage');
        }
        return { status: 'SUCCESS', taxCode: `PG-TAX-${ref}` };
      },
    });

    const t0 = new Date('2026-12-14T12:00:00Z');
    await expect(
      runMoadian(
        TEST_T1,
        { invoiceId: 'PG-INV-1', taxId: 'T1', totalMinorUnits: '25000000' },
        { now: () => t0, leaseTtlMs: 15_000 },
      ),
    ).rejects.toThrow('simulated Moadian outage');

    expect(signCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBe(3);

    // Simulate a worker crash while RUNNING with an expired lease (via admin/owner helper)
    await testDb.rawQuery(
      `UPDATE "durable_workflows"
       SET "status" = 'RUNNING', "lease_expires_at" = $1
       WHERE "tenant_id" = $2 AND "idempotency_key" = 'moadian:PG-INV-1'`,
      ['2026-12-14T12:00:15Z', TEST_T1],
    );

    const tRecover = new Date('2026-12-14T12:01:00Z');
    const summary = await engine.recoverStaleWorkflows(TEST_T1, { now: () => tRecover });
    expect(summary.recovered).toBe(1);
    expect(summary.failed).toBe(0);

    // Sign & submit were replayed directly from PostgreSQL step checkpoints!
    expect(signCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBe(4);

    // Duplicate invocation returns cached COMPLETED result without re-running any step
    const replay = await runMoadian(
      TEST_T1,
      { invoiceId: 'PG-INV-1', taxId: 'T1', totalMinorUnits: '25000000' },
      { now: () => tRecover },
    );
    expect(replay.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(replay.replayed).toBe(true);
    expect(replay.output.taxCode).toBe('PG-TAX-PG-REF-1405-01');
    expect(signCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBe(4);
  });

  it('enforces PostgreSQL FORCE RLS between TEST_T1 and TEST_T2 under roxira_app', async () => {
    const runXRechnung = createXRechnungDispatchRunner(engine, {
      renderUblXml: async (inp) => ({ xmlHash: `pg-h-${inp.invoiceId}`, xml: '<Invoice/>' }),
      validateSchematron: async () => ({ valid: true, profile: 'XRechnung-3.0' }),
      dispatchPeppol: async (p) => ({ transmissionId: `pg-peppol-${p.xmlHash}` }),
    });

    const wfT1 = await runXRechnung(TEST_T1, {
      invoiceId: 'DE-PG-42',
      leitwegId: '991-12345-67',
      totalMinorUnits: '99000',
    });
    expect(wfT1.status).toBe(DurableWorkflowStatus.COMPLETED);

    // Tenant 2 via TenantScope sees NOTHING from Tenant 1
    expect(await repo.findWorkflowById(TEST_T2, wfT1.workflowId)).toBeNull();
    expect(await repo.listSteps(TEST_T2, wfT1.workflowId)).toEqual([]);

    // Direct unbound read as roxira_app (without app.tenant_id) must return 0 rows under FORCE RLS
    const unboundRows = await testDb.app.query(
      `SELECT id FROM "durable_workflows" WHERE id = $1`,
      [wfT1.workflowId],
    );
    expect(unboundRows).toEqual([]);

    // Direct cross-tenant read bound to TEST_T2 must return 0 rows even without WHERE tenant_id
    const crossTenantRows = await testDb.scope.run(TEST_T2, async (manager) => {
      // tenant-scope-ok: test verifying FORCE RLS isolation under TEST_T2 transaction
      return manager.query(`SELECT id FROM "durable_workflows" WHERE id = $1`, [wfT1.workflowId]);
    });
    expect(crossTenantRows).toEqual([]);
  });

  it('resumes heavy queue batch from exact failing chunk on PostgreSQL 17', async () => {
    const seenChunks: number[] = [];
    let failOnce = true;

    const runBatch = createHeavyQueueBatchRunner(engine, async (chunkIndex, items) => {
      seenChunks.push(chunkIndex);
      if (chunkIndex === 1 && failOnce) {
        failOnce = false;
        throw new Error('pg batch chunk 1 failure');
      }
      return { count: items.length };
    });

    await expect(
      runBatch(TEST_T2, { batchId: 'PG-BATCH-1', items: ['i1', 'i2', 'i3', 'i4', 'i5'], chunkSize: 2 }),
    ).rejects.toThrow('pg batch chunk 1 failure');

    expect(seenChunks).toEqual([0, 1]);

    const recovered = await engine.recoverStaleWorkflows(TEST_T2);
    expect(recovered.recovered).toBe(1);
    expect(seenChunks).toEqual([0, 1, 1, 2]);
  });
});
