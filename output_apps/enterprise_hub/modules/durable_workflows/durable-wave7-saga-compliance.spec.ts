import 'reflect-metadata';
import { DataSource, EntityManager } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import {
  createGermanyEn16931Adapter,
  createIranMoadianAdapter,
  createMalaysiaMyInvoisAdapter,
  isWithinMyInvoisCancelWindow,
} from './bridges/compliance';
import { PersistedCompensationRecord, SagaCompensationEngine } from './compensation.engine';
import { DlqBatchReplayService } from './dlq-replay.service';
import { DurableWorkflowStatus } from './durable-workflow.types';
import { resolveEventWaitState } from './event-waiter.policy';
import { DurableWorkflowCompensationsRepository } from './repositories/durable-workflow-compensations.repository';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';
import { AgentStepBudgetExceededError, AgentStepBudgetTracker } from './step-budget.policy';

const T1 = '11111111-1111-4111-8111-111111111111';

function buildEngine() {
  const wfs: Array<Record<string, unknown>> = [];
  const steps: Array<Record<string, unknown>> = [];
  const ds = {
    transaction: async <T>(cb: (m: EntityManager) => Promise<T>): Promise<T> => {
      const m = {
        queryRunner: { data: {} },
        query: async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
          const q = sql.replace(/\s+/g, ' ').trim();
          if (q.startsWith("SELECT set_config('app.tenant_id'")) return [{ set_config: params[0] }];
          if (q.startsWith('INSERT INTO durable_workflows')) {
            const [id, tid, wfName, idemKey, inp, maxAtt, nowIso] = params as [
              string, string, string, string, string, number, string,
            ];
            if (!wfs.find((w) => w.tenant_id === tid && w.workflow_name === wfName && w.idempotency_key === idemKey)) {
              wfs.push({
                id, tenant_id: tid, workflow_name: wfName, idempotency_key: idemKey,
                status: 'PENDING', input_json: JSON.parse(inp), output_json: null, error_message: null,
                attempt_count: 0, max_attempts: maxAtt, lease_owner: null, lease_expires_at: null,
                wakeup_at: null, waiting_event_key: null, dead_lettered_at: null, dead_letter_reason: null,
                started_at: null, completed_at: null, created_at: nowIso, updated_at: nowIso,
              });
            }
            return [];
          }
          if (q.startsWith('SELECT') && q.includes('FROM durable_workflows') && q.includes('idempotency_key = $3')) {
            const [tid, wfName, idemKey] = params as [string, string, string];
            return wfs.filter((w) => w.tenant_id === tid && w.workflow_name === wfName && w.idempotency_key === idemKey).slice(0, 1).map((w) => ({ ...w }));
          }
          if (q.startsWith('SELECT') && q.includes('FROM durable_workflows') && q.includes('AND id = $2')) {
            const [tid, id] = params as [string, string];
            return wfs.filter((w) => w.tenant_id === tid && w.id === id).slice(0, 1).map((w) => ({ ...w }));
          }
          if (q.startsWith('SELECT') && q.includes("status = 'DEAD_LETTER'")) {
            const [tid] = params as [string];
            return wfs.filter((w) => w.tenant_id === tid && w.status === 'DEAD_LETTER').map((w) => ({ ...w }));
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'RUNNING'")) {
            const [tid, id, owner, expIso, nowIso] = params as [string, string, string, string, string];
            const row = wfs.find((w) => w.tenant_id === tid && w.id === id && Number(w.attempt_count) < Number(w.max_attempts));
            if (!row) return [];
            row.status = 'RUNNING';
            row.attempt_count = Number(row.attempt_count) + 1;
            row.lease_owner = owner;
            row.lease_expires_at = expIso;
            row.started_at = row.started_at ?? nowIso;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'COMPLETED'")) {
            const [tid, id, outStr, nowIso] = params as [string, string, string, string];
            const row = wfs.find((w) => w.tenant_id === tid && w.id === id);
            if (!row) return [];
            row.status = 'COMPLETED';
            row.output_json = JSON.parse(outStr);
            row.completed_at = nowIso;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'DEAD_LETTER'")) {
            const [tid, id, reason, nowIso] = params as [string, string, string, string];
            const row = wfs.find((w) => w.tenant_id === tid && w.id === id);
            if (!row) return [];
            row.status = 'DEAD_LETTER';
            row.error_message = reason;
            row.dead_letter_reason = reason;
            row.dead_lettered_at = nowIso;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'PENDING'")) {
            const [tid, id, addAtt, nowIso] = params as [string, string, number, string];
            const row = wfs.find((w) => w.tenant_id === tid && w.id === id && w.status === 'DEAD_LETTER');
            if (!row) return [];
            row.status = 'PENDING';
            row.max_attempts = Math.max(Number(row.max_attempts), Number(row.attempt_count)) + addAtt;
            row.dead_lettered_at = null;
            row.dead_letter_reason = null;
            row.error_message = null;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith('SELECT') && q.includes('FROM durable_workflow_steps') && q.includes('step_key = $3')) {
            const [tid, wfId, sKey] = params as [string, string, string];
            return steps.filter((s) => s.tenant_id === tid && s.workflow_id === wfId && s.step_key === sKey).slice(0, 1).map((s) => ({ ...s }));
          }
          if (q.startsWith('INSERT INTO durable_workflow_steps') && q.includes("'RUNNING'")) {
            const [id, tid, wfId, sKey, sIdx, nowIso] = params as [string, string, string, string, number, string];
            let row = steps.find((s) => s.tenant_id === tid && s.workflow_id === wfId && s.step_key === sKey);
            if (row) {
              row.status = 'RUNNING';
              row.attempt_count = Number(row.attempt_count) + 1;
              row.error_message = null;
              row.updated_at = nowIso;
            } else {
              row = {
                id, tenant_id: tid, workflow_id: wfId, step_key: sKey, step_index: sIdx,
                status: 'RUNNING', output_json: null, error_message: null, attempt_count: 1,
                started_at: nowIso, completed_at: null, created_at: nowIso, updated_at: nowIso,
              };
              steps.push(row);
            }
            return [{ ...row }];
          }
          if (q.startsWith('INSERT INTO durable_workflow_steps') && q.includes("'COMPLETED'")) {
            const [id, tid, wfId, sKey, sIdx, outStr, nowIso] = params as [string, string, string, string, number, string, string];
            let row = steps.find((s) => s.tenant_id === tid && s.workflow_id === wfId && s.step_key === sKey);
            if (row) {
              row.status = 'COMPLETED';
              row.output_json = JSON.parse(outStr);
              row.error_message = null;
              row.completed_at = nowIso;
              row.updated_at = nowIso;
            } else {
              row = {
                id, tenant_id: tid, workflow_id: wfId, step_key: sKey, step_index: sIdx,
                status: 'COMPLETED', output_json: JSON.parse(outStr), error_message: null, attempt_count: 1,
                started_at: nowIso, completed_at: nowIso, created_at: nowIso, updated_at: nowIso,
              };
              steps.push(row);
            }
            return [{ ...row }];
          }
          if (q.startsWith('INSERT INTO durable_workflow_steps') && q.includes("'FAILED'")) {
            const [id, tid, wfId, sKey, sIdx, errMsg, nowIso] = params as [string, string, string, string, number, string, string];
            let row = steps.find((s) => s.tenant_id === tid && s.workflow_id === wfId && s.step_key === sKey);
            if (row) {
              row.status = 'FAILED';
              row.error_message = errMsg;
              row.updated_at = nowIso;
            } else {
              row = {
                id, tenant_id: tid, workflow_id: wfId, step_key: sKey, step_index: sIdx,
                status: 'FAILED', output_json: null, error_message: errMsg, attempt_count: 1,
                started_at: nowIso, completed_at: null, created_at: nowIso, updated_at: nowIso,
              };
              steps.push(row);
            }
            return [{ ...row }];
          }
          throw new Error(`Unhandled SQL in wave7 spec: ${q}`);
        },
      } as unknown as EntityManager;
      return cb(m);
    },
  };
  const tenantScope = new TenantScope(ds as unknown as DataSource);
  const repo = new DurableWorkflowsRepository(tenantScope);
  const engine = new DurableWorkflowEngine(repo);
  return { engine, repo, tenantScope };
}

describe('Wave 7 Agentic Saga, Step Budgets, Event Policies, DLQ Replay & IR/DE/MY Bridges', () => {
  it('executes Saga rollback in reverse order, persists compensation state, and escalates to DLQ when compensation fails', async () => {
    const order: string[] = [];
    const persisted: PersistedCompensationRecord[] = [];
    const saga = new SagaCompensationEngine({
      saveRegistered: async (r) => { persisted.push({ ...r }); },
      markStatus: async (_tid, _wfId, sKey, status, err) => {
        const found = persisted.find((x) => x.stepKey === sKey);
        if (found) { found.status = status; found.errorMessage = err; }
      },
      loadForWorkflow: async () => persisted,
    });
    await saga.registerDurable(T1, 'wf-1', 'step1', async () => { order.push('comp1'); });
    await saga.registerDurable(T1, 'wf-1', 'step2', async () => { order.push('comp2'); });

    const repOk = await saga.rollbackAll(T1, 'wf-1', 'downstream error');
    expect(repOk.phaseStatus).toBe('COMPENSATED');
    expect(repOk.tenantId).toBe(T1);
    expect(order).toEqual(['comp2', 'comp1']);
    expect(persisted.every((r) => r.status === 'COMPENSATED')).toBe(true);

    const sagaFail = new SagaCompensationEngine();
    sagaFail.register('step1', async () => { throw new Error('rollback boom'); });
    let dlqReason = '';
    const repFail = await sagaFail.rollbackAll(T1, 'wf-2', 'fatal error', async (r) => {
      dlqReason = r;
    });
    expect(repFail.phaseStatus).toBe('COMPENSATION_FAILED');
    expect(repFail.dlqEscalated).toBe(true);
    expect(dlqReason).toContain('DEAD_LETTER');
    expect(dlqReason).toContain('step1: rollback boom');
  });

  it('enforces active step budgets and event deadline policies', () => {
    const tracker = new AgentStepBudgetTracker(T1, { maxSteps: 2, maxTokenBudget: 100 });
    tracker.assertBeforeStep({ activeStepDurationMs: 50, estimatedTokens: 50 });
    tracker.recordCompletion({ activeStepDurationMs: 50, tokensUsed: 50 });
    expect(() => tracker.assertBeforeStep({ activeStepDurationMs: 50, estimatedTokens: 60 })).toThrow(AgentStepBudgetExceededError);

    const dec = resolveEventWaitState(
      { eventKey: 'ack', priority: 'high', deadlineAtMs: 5_000, onTimeout: 'fallback', fallbackValue: { ok: false } },
      6_000,
      null,
    );
    expect(dec).toEqual({ action: 'timeout-fallback', value: { ok: false } });
  });

  it('supports dryRun: true default and filtered replay in DlqBatchReplayService', async () => {
    const { engine, repo, tenantScope } = buildEngine();
    engine.registerWorkflow('compliance.ir.moadian', async () => {
      throw new Error('ERR_CERT_EXPIRED');
    });
    await expect(
      engine.startOrResume(T1, 'compliance.ir.moadian', 'dlq-item-1', {}, async () => {
        throw new Error('ERR_CERT_EXPIRED');
      }, { maxAttempts: 1 }),
    ).rejects.toThrow('ERR_CERT_EXPIRED');

    const svc = new DlqBatchReplayService(repo, tenantScope);
    const preview = await svc.replayBatch({ tenantId: T1, callerTenantId: T1, errorCode: 'ERR_CERT_EXPIRED' });
    expect(preview.dryRun).toBe(true);
    expect(preview.matchedCount).toBe(1);
    expect(preview.requeuedCount).toBe(0);
    expect(preview.diffs[0].beforeStatus).toBe(DurableWorkflowStatus.DEAD_LETTER);
    expect(preview.diffs[0].afterStatus).toBe(DurableWorkflowStatus.PENDING);

    const applied = await svc.replayBatch({ tenantId: T1, callerTenantId: T1, errorCode: 'ERR_CERT_EXPIRED', dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.requeuedCount).toBe(1);
  });

  it('runs IR Moadian, DE EN16931, and MY MyInvois (72h window) compliance adapters and compensates with real IDs', async () => {
    const { engine } = buildEngine();
    const ir = createIranMoadianAdapter(engine, {
      sendPacket: async () => ({ fiscalReference: 'IR-REF-1' }),
      pollReceipt: async () => 'accepted',
    });
    const rIr = await ir.submitDocument(T1, {
      invoiceId: 'INV-IR-1',
      taxId22: '1234567890123456789012',
      pattern: 1,
      grossDecimal: '100000',
    });
    expect(rIr.accepted).toBe(true);

    const cancelledPeppol: string[] = [];
    const de = createGermanyEn16931Adapter(engine, {
      signCloudTse: async () => ({ tseSignatureCounter: 'TSE-42' }),
      transmitPeppol: async () => ({ peppolTransmissionId: 'PEPPOL-99' }),
      cancelPeppolTransmission: async (txId) => { cancelledPeppol.push(txId); },
    });
    const rDe = await de.submitDocument(T1, {
      invoiceNumber: 'DE-2026-88',
      leitwegId: '991-12345-67',
      format: 'XRechnung',
      grossEurDecimal: '250.00',
    });
    expect(rDe.accepted).toBe(true);
    await de.compensateDocument!(T1, {
      invoiceNumber: 'DE-2026-88',
      leitwegId: '991-12345-67',
      format: 'XRechnung',
      grossEurDecimal: '250.00',
      peppolTransmissionId: rDe.peppolTransmissionId,
    }, 'cancel-de');
    expect(cancelledPeppol).toEqual(['PEPPOL-99']);

    const tIssued = Date.parse('2026-12-10T10:00:00Z');
    expect(isWithinMyInvoisCancelWindow('2026-12-10T10:00:00Z', tIssued + 48 * 3_600_000, 72)).toBe(true);
    expect(isWithinMyInvoisCancelWindow('2026-12-10T10:00:00Z', tIssued + 73 * 3_600_000, 72)).toBe(false);

    const cancelledMy: string[] = [];
    const my = createMalaysiaMyInvoisAdapter(engine, {
      submitBatch: async () => ({ lhdnUuid: 'MY-UUID-7', accepted: true }),
      cancelWithinWindow: async (uuid) => { cancelledMy.push(uuid); },
      nowMs: () => tIssued + 10 * 3_600_000,
    });
    const rMy = await my.submitDocument(T1, {
      documentCode: 'MY-INV-7',
      tin: 'C1234567890',
      issuedAtIso: '2026-12-10T10:00:00Z',
    });
    expect(rMy.within72hCancelWindow).toBe(true);
    await my.compensateDocument!(T1, {
      documentCode: 'MY-INV-7',
      tin: 'C1234567890',
      issuedAtIso: '2026-12-10T10:00:00Z',
      lhdnUuid: rMy.lhdnUuid,
    }, 'void-my');
    expect(cancelledMy).toEqual(['MY-UUID-7']);
  });

  it('enforces TenantScope binding and cross-tenant isolation in DurableWorkflowCompensationsRepository and DlqBatchReplayService', async () => {
    const T2 = '22222222-2222-4222-8222-222222222222';
    type Row = {
      tenant_id: string;
      workflow_id: string;
      step_key: string;
      step_order: number;
      status: 'REGISTERED' | 'COMPENSATED' | 'COMPENSATION_FAILED';
      error_message: string | null;
    };
    const rows: Row[] = [];
    const boundTenants: string[] = [];

    const rlsDataSource = {
      transaction: async <T>(cb: (m: unknown) => Promise<T>): Promise<T> => {
        let activeTenant = '';
        const manager = {
          queryRunner: { data: {} as Record<string, unknown> },
          query: async (sql: string, params: unknown[] = []) => {
            if (sql.includes("set_config('app.tenant_id'")) {
              activeTenant = String(params[0] ?? '');
              boundTenants.push(activeTenant);
              return [];
            }
            if (sql.includes('INSERT INTO "durable_workflow_compensations"')) {
              const [tid, wid, sKey, order, status, errMsg] = params as [
                string,
                string,
                string,
                number,
                Row['status'],
                string | null,
              ];
              if (tid !== activeTenant) throw new Error('RLS violation: tenant mismatch on insert');
              if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wid)) throw new Error(`Invalid UUID workflow_id on insert: ${wid}`);
              const existing = rows.find((r) => r.tenant_id === tid && r.workflow_id === wid && r.step_key === sKey);
              if (existing) {
                if (existing.status !== 'COMPENSATED') {
                  existing.step_order = order;
                }
                if (existing.status !== 'COMPENSATED' && existing.status !== 'COMPENSATION_FAILED') {
                  existing.status = status;
                  existing.error_message = errMsg;
                }
              } else {
                rows.push({
                  tenant_id: tid,
                  workflow_id: wid,
                  step_key: sKey,
                  step_order: order,
                  status,
                  error_message: errMsg,
                });
              }
              return [];
            }
            if (sql.includes('UPDATE "durable_workflow_compensations"')) {
              expect(sql).toContain('WHERE "tenant_id" = $1');
              const [tid, wid, sKey, status, errMsg] = params as [
                string,
                string,
                string,
                Row['status'],
                string | null,
              ];
              if (tid !== activeTenant) throw new Error('RLS violation: tenant mismatch on update');
              if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wid)) throw new Error(`Invalid UUID workflow_id on update: ${wid}`);
              const target = rows.find(
                (r) => r.tenant_id === activeTenant && r.tenant_id === tid && r.workflow_id === wid && r.step_key === sKey,
              );
              if (target) {
                target.status = status;
                target.error_message = errMsg;
              }
              return [];
            }
            if (sql.includes('FROM "durable_workflow_compensations"')) {
              expect(sql).toContain('WHERE "tenant_id" = $1');
              const [tid, wid] = params as [string, string];
              if (tid !== activeTenant) throw new Error('RLS violation: tenant mismatch on select');
              if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wid)) throw new Error(`Invalid UUID workflow_id on select: ${wid}`);
              return rows
                .filter((r) => r.tenant_id === activeTenant && r.tenant_id === tid && r.workflow_id === wid)
                .sort((a, b) => a.step_order - b.step_order);
            }
            return [];
          },
        };
        return cb(manager);
      },
    };

    const scope = new TenantScope(rlsDataSource as unknown as DataSource);
    const compRepo = new DurableWorkflowCompensationsRepository(scope);
    const runSpy = jest.spyOn(scope, 'run');

    const saga = new SagaCompensationEngine(compRepo, scope);
    await saga.registerDurable(T1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ir_send_packet', async () => undefined);
    expect(runSpy).toHaveBeenCalledWith(T1, expect.any(Function));
    expect(boundTenants).toContain(T1);

    const t1Loaded = await compRepo.loadForWorkflow(T1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const t2Loaded = await compRepo.loadForWorkflow(T2, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(t1Loaded).toHaveLength(1);
    expect(t2Loaded).toHaveLength(0);

    const report = await saga.rollbackAll(T1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'test-rls-rollback');
    expect(report.phaseStatus).toBe('COMPENSATED');
    expect((await compRepo.loadForWorkflow(T1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))[0].status).toBe('COMPENSATED');

    // Verify Iran Moadian adapter rolls back exactly once (no double rollback) when poll fails
    const { engine } = buildEngine();
    const rollbacks: string[] = [];
    const irFail = createIranMoadianAdapter(engine, {
      sendPacket: async () => ({ fiscalReference: 'IR-REF-FAIL' }),
      pollReceipt: async () => {
        throw new Error('POLL_TIMEOUT');
      },
      rollbackSubmission: async (_doc, reason) => {
        rollbacks.push(reason);
      },
      compensationStore: compRepo,
      tenantScope: scope,
    });
    await expect(
      irFail.submitDocument(T1, {
        invoiceId: 'INV-IR-FAIL',
        taxId22: '9999999999999999999999',
        pattern: 1,
        grossDecimal: '50000',
      }),
    ).rejects.toThrow('POLL_TIMEOUT');
    expect(rollbacks).toHaveLength(1);
    const irRows = rows.filter((r) => r.tenant_id === T1 && r.step_key === 'ir_send_packet' && r.workflow_id !== 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(irRows).toHaveLength(1);
    expect(irRows[0].workflow_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect((await compRepo.loadForWorkflow(T1, irRows[0].workflow_id))[0]?.status).toBe('COMPENSATED');

    // Verify invalid inputs rejected cleanly in isWithinMyInvoisCancelWindow & event-waiter policy
    expect(() => isWithinMyInvoisCancelWindow('not-a-date', Date.now(), 72)).toThrow('Invalid MyInvois issuedAtIso');
    expect(() => isWithinMyInvoisCancelWindow('2026-12-10T10:00:00Z', Number.NaN, 72)).toThrow('Invalid MyInvois nowMs');
    expect(
      resolveEventWaitState({ eventKey: 'open-wait', priority: 'normal', onTimeout: 'fail' }, 1_000, null),
    ).toEqual({ action: 'wait', remainingMs: Number.POSITIVE_INFINITY, priority: 'normal' });
    expect(
      resolveEventWaitState(
        { eventKey: 'inf-wait', priority: 'high', deadlineAtMs: Number.POSITIVE_INFINITY, onTimeout: 'fail' },
        1_000,
        null,
      ),
    ).toEqual({ action: 'wait', remainingMs: Number.POSITIVE_INFINITY, priority: 'high' });
    const nanDec = resolveEventWaitState(
      { eventKey: 'nan-wait', priority: 'low', deadlineAtMs: Number.NaN, onTimeout: 'fail' },
      1_000,
      null,
    );
    expect(nanDec.action).toBe('timeout-fail');
    if (nanDec.action === 'timeout-fail') {
      expect(nanDec.reason).toContain('invalid deadline (NaN)');
    }

    // ON CONFLICT in saveRegistered must NOT regress COMPENSATED back to REGISTERED
    await compRepo.saveRegistered({
      workflowId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: T1,
      stepKey: 'ir_send_packet',
      order: 9,
      status: 'REGISTERED',
    });
    expect((await compRepo.loadForWorkflow(T1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))[0].status).toBe('COMPENSATED');

    // SagaCompensationEngine deduplicates repeated registrations for the same stepKey on retry
    const retryExecuted: string[] = [];
    const retrySaga = new SagaCompensationEngine();
    retrySaga.register('de_peppol_send', async () => { retryExecuted.push('attempt-1'); });
    retrySaga.register('de_peppol_send', async () => { retryExecuted.push('attempt-2'); });
    expect(retrySaga.listRegistered()).toHaveLength(1);
    const retryRep = await retrySaga.rollbackAll(T1, 'wf-retry-dedup', 'retry-test');
    expect(retryRep.phaseStatus).toBe('COMPENSATED');
    expect(retryExecuted).toEqual(['attempt-2']);

    // recordCompletion checks maxDurationMs before mutating internal counters
    const durTracker = new AgentStepBudgetTracker(T1, { maxDurationMs: 100 });
    expect(() => durTracker.recordCompletion({ activeStepDurationMs: 150 })).toThrow(AgentStepBudgetExceededError);
    expect(durTracker.usage().stepsExecuted).toBe(0);
    expect(durTracker.usage().activeElapsedMs).toBe(0);

    // DlqBatchReplayService rejects mismatched or empty callerTenantId
    const { repo: dlqRepo, tenantScope: dlqScope } = buildEngine();
    const dlqSvc = new DlqBatchReplayService(dlqRepo, dlqScope);
    await expect(dlqSvc.replayBatch({ tenantId: T1, callerTenantId: T2 })).rejects.toThrow('Tenant mismatch');
    await expect(dlqSvc.replayBatch({ tenantId: T1, callerTenantId: '' })).rejects.toThrow('Tenant mismatch');
    await expect(
      dlqSvc.replayBatch({ tenantId: T1, callerTenantId: undefined as unknown as string }),
    ).rejects.toThrow('Tenant mismatch or missing callerTenantId');

    // Verify DE and MY adapters persist compensations using valid PostgreSQL UUIDs and handle MY outside-72h cleanly
    const deWithRepo = createGermanyEn16931Adapter(engine, {
      signCloudTse: async () => ({ tseSignatureCounter: 'TSE-UUID-1' }),
      transmitPeppol: async () => ({ peppolTransmissionId: 'PEPPOL-UUID-1' }),
      cancelPeppolTransmission: async () => undefined,
      compensationStore: compRepo,
      tenantScope: scope,
    });
    const deRes = await deWithRepo.submitDocument(T1, {
      invoiceNumber: 'DE-UUID-1',
      leitwegId: '991-00000-01',
      format: 'XRechnung',
      grossEurDecimal: '100.00',
    });
    expect(deRes.accepted).toBe(true);
    await deWithRepo.compensateDocument!(
      T1,
      {
        invoiceNumber: 'DE-UUID-1',
        leitwegId: '991-00000-01',
        format: 'XRechnung',
        grossEurDecimal: '100.00',
        peppolTransmissionId: 'PEPPOL-UUID-1',
      },
      'manual-cancel',
    );

    const oldIssuedMs = Date.parse('2026-12-01T00:00:00Z');
    const myLate = createMalaysiaMyInvoisAdapter(engine, {
      submitBatch: async () => ({ lhdnUuid: 'MY-LATE-UUID', accepted: true }),
      cancelWithinWindow: async () => undefined,
      nowMs: () => oldIssuedMs + 80 * 3_600_000,
      compensationStore: compRepo,
      tenantScope: scope,
    });
    const myLateRes = await myLate.submitDocument(T1, {
      documentCode: 'MY-LATE-1',
      tin: 'C9999999999',
      issuedAtIso: '2026-12-01T00:00:00Z',
    });
    expect(myLateRes.accepted).toBe(true);
    expect(myLateRes.within72hCancelWindow).toBe(false);
    await myLate.compensateDocument!(
      T1,
      {
        documentCode: 'MY-LATE-1',
        tin: 'C9999999999',
        issuedAtIso: '2026-12-01T00:00:00Z',
        lhdnUuid: 'MY-LATE-UUID',
      },
      'late-void',
    );
    const lateRow = rows.find((r) => r.tenant_id === T1 && r.step_key === 'my_cancel_72h');
    expect(lateRow?.status).toBe('COMPENSATION_FAILED');
  });
});
