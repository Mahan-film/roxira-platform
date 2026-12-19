import 'reflect-metadata';
import { DataSource, EntityManager } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import {
  createHeavyQueueBatchRunner,
  createMoadianSubmissionRunner,
  createXRechnungDispatchRunner,
} from './adapters/critical-workflows';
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

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

interface StoredWorkflowRow {
  id: string;
  tenant_id: string;
  workflow_name: string;
  idempotency_key: string;
  status: string;
  input_json: Record<string, unknown>;
  output_json: unknown | null;
  error_message: string | null;
  attempt_count: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  wakeup_at: string | null;
  waiting_event_key: string | null;
  dead_lettered_at: string | null;
  dead_letter_reason: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface StoredStepRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  step_key: string;
  step_index: number;
  status: string;
  output_json: unknown | null;
  error_message: string | null;
  attempt_count: number;
  started_at: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

class InMemoryRlsPostgres {
  readonly workflows: StoredWorkflowRow[] = [];
  readonly steps: StoredStepRow[] = [];
  setConfigCalls = 0;

  createDataSource(): DataSource {
    const fakeDs = {
      transaction: async <T>(cb: (manager: EntityManager) => Promise<T>): Promise<T> => {
        let activeTenantId: string | null = null;
        const queryRunner = { data: {} as Record<string, unknown> };

        const requireRlsTenant = (): string => {
          if (!activeTenantId) {
            throw new Error('RLS violation: app.tenant_id is not bound on this transaction');
          }
          return activeTenantId;
        };

        const manager = {
          queryRunner,
          query: async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
            const normalized = sql.replace(/\s+/g, ' ').trim();

            if (normalized.startsWith("SELECT set_config('app.tenant_id'")) {
              activeTenantId = String(params[0]);
              this.setConfigCalls += 1;
              return [{ set_config: activeTenantId }];
            }

            const rlsTenant = requireRlsTenant();

            if (normalized.startsWith('INSERT INTO durable_workflows')) {
              const [id, tenantId, workflowName, idemKey, inputStr, maxAttempts, nowIso] = params as [
                string, string, string, string, string, number, string,
              ];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflows');
              const exists = this.workflows.find(
                (w) => w.tenant_id === rlsTenant && w.workflow_name === workflowName && w.idempotency_key === idemKey,
              );
              if (!exists) {
                this.workflows.push({
                  id,
                  tenant_id: tenantId,
                  workflow_name: workflowName,
                  idempotency_key: idemKey,
                  status: 'PENDING',
                  input_json: JSON.parse(inputStr),
                  output_json: null,
                  error_message: null,
                  attempt_count: 0,
                  max_attempts: maxAttempts,
                  lease_owner: null,
                  lease_expires_at: null,
                  wakeup_at: null,
                  waiting_event_key: null,
                  dead_lettered_at: null,
                  dead_letter_reason: null,
                  started_at: null,
                  completed_at: null,
                  created_at: nowIso,
                  updated_at: nowIso,
                });
              }
              return [];
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_name') && normalized.includes('idempotency_key = $3')) {
              const [tenantId, workflowName, idemKey] = params as [string, string, string];
              return this.workflows
                .filter(
                  (w) =>
                    w.tenant_id === rlsTenant &&
                    w.tenant_id === tenantId &&
                    w.workflow_name === workflowName &&
                    w.idempotency_key === idemKey,
                )
                .slice(0, 1)
                .map((w) => ({ ...w }));
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_name') && normalized.includes('AND id = $2')) {
              const [tenantId, id] = params as [string, string];
              return this.workflows
                .filter((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id)
                .slice(0, 1)
                .map((w) => ({ ...w }));
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_name') && normalized.includes("status = 'DEAD_LETTER'")) {
              if (normalized.includes('workflow_name = $2')) {
                const [tenantId, wfName, limit] = params as [string, string, number];
                return this.workflows
                  .filter((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.status === 'DEAD_LETTER' && w.workflow_name === wfName)
                  .slice(0, limit)
                  .map((w) => ({ ...w }));
              }
              const [tenantId, limit] = params as [string, number];
              return this.workflows
                .filter((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.status === 'DEAD_LETTER')
                .slice(0, limit)
                .map((w) => ({ ...w }));
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_name') && normalized.includes("status IN ('PENDING', 'FAILED')")) {
              const [tenantId, nowIso, limit] = params as [string, string, number];
              return this.workflows
                .filter((w) => {
                  if (w.tenant_id !== rlsTenant || w.tenant_id !== tenantId) return false;
                  if ((w.status === 'PENDING' || w.status === 'FAILED') && w.attempt_count < w.max_attempts) return true;
                  if (w.status === 'RUNNING' && w.attempt_count < w.max_attempts && w.lease_expires_at !== null && w.lease_expires_at <= nowIso) return true;
                  if (w.status === 'SLEEPING' && (w.wakeup_at === null || w.wakeup_at <= nowIso)) return true;
                  return false;
                })
                .sort((a, b) => (a.wakeup_at ?? a.created_at).localeCompare(b.wakeup_at ?? b.created_at))
                .slice(0, limit)
                .map((w) => ({ ...w }));
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'RUNNING'")) {
              const [tenantId, id, leaseOwner, leaseExpiresIso, nowIso] = params as [
                string, string, string, string, string,
              ];
              const row = this.workflows.find((w) => {
                if (w.tenant_id !== rlsTenant || w.tenant_id !== tenantId || w.id !== id) return false;
                if (w.status === 'SLEEPING') {
                  return w.wakeup_at === null || w.wakeup_at <= nowIso;
                }
                return (
                  ['PENDING', 'RUNNING', 'FAILED'].includes(w.status) &&
                  (w.lease_expires_at === null || w.lease_expires_at <= nowIso || w.lease_owner === leaseOwner) &&
                  w.attempt_count < w.max_attempts
                );
              });
              if (!row) return [];
              const wasSleeping = row.status === 'SLEEPING';
              row.status = 'RUNNING';
              if (!wasSleeping) row.attempt_count += 1;
              row.lease_owner = leaseOwner;
              row.lease_expires_at = leaseExpiresIso;
              row.wakeup_at = null;
              row.started_at = row.started_at ?? nowIso;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'SLEEPING'")) {
              const [tenantId, id, wakeupIso, nowIso] = params as [string, string, string, string];
              const row = this.workflows.find((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id);
              if (!row) return [];
              row.status = 'SLEEPING';
              row.wakeup_at = wakeupIso;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'COMPLETED'")) {
              const [tenantId, id, outputStr, nowIso] = params as [string, string, string, string];
              const row = this.workflows.find((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id);
              if (!row) return [];
              row.status = 'COMPLETED';
              row.output_json = JSON.parse(outputStr);
              row.error_message = null;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.wakeup_at = null;
              row.completed_at = nowIso;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'FAILED'")) {
              const [tenantId, id, errorMsg, nowIso] = params as [string, string, string, string];
              const row = this.workflows.find((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id);
              if (!row) return [];
              row.status = 'FAILED';
              row.error_message = errorMsg;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.wakeup_at = null;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'DEAD_LETTER'")) {
              const [tenantId, id, reason, nowIso] = params as [string, string, string, string];
              const row = this.workflows.find((w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id);
              if (!row) return [];
              row.status = 'DEAD_LETTER';
              row.error_message = reason;
              row.dead_letter_reason = reason;
              row.dead_lettered_at = nowIso;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.wakeup_at = null;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'PENDING'")) {
              const [tenantId, id, addAttempts, nowIso] = params as [string, string, number, string];
              const row = this.workflows.find(
                (w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id && w.status === 'DEAD_LETTER',
              );
              if (!row) return [];
              row.status = 'PENDING';
              row.max_attempts = Math.max(row.max_attempts, row.attempt_count) + addAttempts;
              row.dead_lettered_at = null;
              row.dead_letter_reason = null;
              row.error_message = null;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.wakeup_at = null;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'CANCELLED'")) {
              const [tenantId, id, reason, nowIso] = params as [string, string, string, string];
              const row = this.workflows.find(
                (w) => w.tenant_id === rlsTenant && w.tenant_id === tenantId && w.id === id && !['COMPLETED', 'CANCELLED'].includes(w.status),
              );
              if (!row) return [];
              row.status = 'CANCELLED';
              row.error_message = reason;
              row.lease_owner = null;
              row.lease_expires_at = null;
              row.wakeup_at = null;
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_id, step_key') && normalized.includes('step_key = $3')) {
              const [tenantId, workflowId, stepKey] = params as [string, string, string];
              return this.steps
                .filter((s) => s.tenant_id === rlsTenant && s.tenant_id === tenantId && s.workflow_id === workflowId && s.step_key === stepKey)
                .slice(0, 1)
                .map((s) => ({ ...s }));
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_id, step_key') && normalized.includes('ORDER BY step_index')) {
              const [tenantId, workflowId] = params as [string, string];
              return this.steps
                .filter((s) => s.tenant_id === rlsTenant && s.tenant_id === tenantId && s.workflow_id === workflowId)
                .sort((a, b) => a.step_index - b.step_index)
                .map((s) => ({ ...s }));
            }

            if (normalized.startsWith('INSERT INTO durable_workflow_steps') && normalized.includes("'RUNNING'")) {
              const [id, tenantId, workflowId, stepKey, stepIndex, nowIso] = params as [string, string, string, string, number, string];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find((s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey);
              if (row) {
                row.status = 'RUNNING';
                row.attempt_count += 1;
                row.error_message = null;
                row.updated_at = nowIso;
              } else {
                row = {
                  id, tenant_id: tenantId, workflow_id: workflowId, step_key: stepKey, step_index: stepIndex,
                  status: 'RUNNING', output_json: null, error_message: null, attempt_count: 1,
                  started_at: nowIso, completed_at: null, created_at: nowIso, updated_at: nowIso,
                };
                this.steps.push(row);
              }
              return [{ ...row }];
            }

            if (normalized.startsWith('INSERT INTO durable_workflow_steps') && normalized.includes("'COMPLETED'")) {
              const [id, tenantId, workflowId, stepKey, stepIndex, outputStr, nowIso] = params as [string, string, string, string, number, string, string];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find((s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey);
              if (row) {
                row.status = 'COMPLETED';
                row.output_json = JSON.parse(outputStr);
                row.error_message = null;
                row.completed_at = nowIso;
                row.updated_at = nowIso;
              } else {
                row = {
                  id, tenant_id: tenantId, workflow_id: workflowId, step_key: stepKey, step_index: stepIndex,
                  status: 'COMPLETED', output_json: JSON.parse(outputStr), error_message: null, attempt_count: 1,
                  started_at: nowIso, completed_at: nowIso, created_at: nowIso, updated_at: nowIso,
                };
                this.steps.push(row);
              }
              return [{ ...row }];
            }

            if (normalized.startsWith('INSERT INTO durable_workflow_steps') && normalized.includes("'FAILED'")) {
              const [id, tenantId, workflowId, stepKey, stepIndex, errMsg, nowIso] = params as [string, string, string, string, number, string, string];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find((s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey);
              if (row) {
                row.status = 'FAILED';
                row.error_message = errMsg;
                row.updated_at = nowIso;
              } else {
                row = {
                  id, tenant_id: tenantId, workflow_id: workflowId, step_key: stepKey, step_index: stepIndex,
                  status: 'FAILED', output_json: null, error_message: errMsg, attempt_count: 1,
                  started_at: nowIso, completed_at: null, created_at: nowIso, updated_at: nowIso,
                };
                this.steps.push(row);
              }
              return [{ ...row }];
            }

            throw new Error(`Unexpected SQL in test harness: ${normalized}`);
          },
        } as unknown as EntityManager;

        return cb(manager);
      },
    };
    return fakeDs as unknown as DataSource;
  }
}

describe('DurableWorkflowEngine (Wave 3 — Sleep, DLQ/Replay, Enterprise Bridges & RLS)', () => {
  let db: InMemoryRlsPostgres;
  let repo: DurableWorkflowsRepository;
  let engine: DurableWorkflowEngine;

  beforeEach(() => {
    db = new InMemoryRlsPostgres();
    const tenantScope = new TenantScope(db.createDataSource());
    repo = new DurableWorkflowsRepository(tenantScope);
    engine = new DurableWorkflowEngine(repo);
  });

  it('executes steps once and returns cached result on duplicate idempotencyKey', async () => {
    let stepCalls = 0;
    const handler = async (ctx: DurableStepContext, input: { invoiceId: string }) => {
      const a = await ctx.step('step_a', async () => {
        stepCalls += 1;
        return { prepared: input.invoiceId };
      });
      return ctx.step('step_b', async () => {
        stepCalls += 1;
        return { done: `${a.prepared}:ok` };
      });
    };

    const first = await engine.startOrResume(TENANT_A, 'test.wf', 'idem-1', { invoiceId: 'INV-1' }, handler);
    expect(first.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(first.output).toEqual({ done: 'INV-1:ok' });

    const second = await engine.startOrResume(TENANT_A, 'test.wf', 'idem-1', { invoiceId: 'INV-1' }, handler);
    expect(second.replayed).toBe(true);
    expect(stepCalls).toBe(2);
  });

  it('supports durable sleep on Moadian bridge: suspends before poll delay and resumes without re-sending', async () => {
    let sendCalls = 0;
    let pollCalls = 0;
    const runMoadian = createMoadianEnterpriseBridge(engine, {
      processSend: async () => {
        sendCalls += 1;
        return 'poll';
      },
      processPoll: async () => {
        pollCalls += 1;
        return pollCalls >= 2 ? 'done' : 'poll';
      },
    });

    const t0 = new Date('2026-12-15T08:00:00Z');
    const r1 = await runMoadian(
      TENANT_A,
      { submissionId: 'SUB-1405', grossDecimalAmount: '1250000.50', pollDelayMs: 30_000, maxPolls: 3 },
      { now: () => t0 },
    );
    expect(r1.status).toBe(DurableWorkflowStatus.SLEEPING);
    expect(r1.wakeupAt?.toISOString()).toBe('2026-12-15T08:00:30.000Z');
    expect(sendCalls).toBe(1);
    expect(pollCalls).toBe(0);

    // Before wakeupAt: recovery scans 0 due workflows
    const tooEarly = await engine.recoverStaleWorkflows(TENANT_A, { now: () => new Date('2026-12-15T08:00:10Z') });
    expect(tooEarly.scanned).toBe(0);

    // At +30s: poll 1 returns 'poll' -> suspends again for poll 2
    const wake1 = await engine.recoverStaleWorkflows(TENANT_A, { now: () => new Date('2026-12-15T08:00:35Z') });
    expect(wake1.sleeping).toBe(1);
    expect(sendCalls).toBe(1);
    expect(pollCalls).toBe(1);

    // At +70s: poll 2 returns 'done' -> workflow completes cleanly
    const wake2 = await engine.recoverStaleWorkflows(TENANT_A, { now: () => new Date('2026-12-15T08:01:10Z') });
    expect(wake2.recovered).toBe(1);
    expect(sendCalls).toBe(1);
    expect(pollCalls).toBe(2);

    const saved = await repo.findWorkflowById(TENANT_A, r1.workflowId);
    expect(saved?.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(saved?.outputJson).toEqual({
      submissionId: 'SUB-1405',
      grossDecimalNormalized: '1250000.50',
      sendOutcome: 'poll',
      finalOutcome: 'done',
      pollsPerformed: 2,
    });
  });

  it('moves exhausted or non-retryable workflows to DEAD_LETTER and enforces tenant-isolated replay', async () => {
    let shouldFail = true;
    const handler = async (ctx: DurableStepContext) => {
      await ctx.step('prepare', async () => 'ok');
      return ctx.step('external_call', async () => {
        if (shouldFail) throw new NonRetryableWorkflowError('upstream certificate expired');
        return { recovered: true };
      });
    };
    engine.registerWorkflow('dlq.demo', handler);

    await expect(
      engine.startOrResume(TENANT_A, 'dlq.demo', 'k1', {}, handler, { maxAttempts: 3 }),
    ).rejects.toThrow('upstream certificate expired');

    const dlqA = await engine.listDeadLetters(TENANT_A);
    const dlqB = await engine.listDeadLetters(TENANT_B);
    expect(dlqA).toHaveLength(1);
    expect(dlqA[0].status).toBe(DurableWorkflowStatus.DEAD_LETTER);
    expect(dlqA[0].deadLetterReason).toContain('certificate expired');
    expect(dlqB).toEqual([]);

    // Tenant B must NEVER be able to replay Tenant A's dead-letter workflow
    await expect(engine.replayDeadLetter(TENANT_B, dlqA[0].id)).rejects.toThrow('not found');

    // Fix upstream issue and replay under Tenant A
    shouldFail = false;
    const replayed = await engine.replayDeadLetter<{ recovered: boolean }>(TENANT_A, dlqA[0].id);
    expect(replayed.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(replayed.output).toEqual({ recovered: true });
    expect(replayed.stepsReplayed).toBe(1); // 'prepare' step was replayed from checkpoint
    expect(await engine.listDeadLetters(TENANT_A)).toEqual([]);
  });

  it('validates XRechnung bridge with exact bigint minor-unit totals and enforces RLS isolation', async () => {
    const runXRechnung = createXRechnungEnterpriseBridge(engine, {
      buildUblDocument: async (args) => ({ xmlHash: `h-${args.grossTotalDecimal}`, xml: '<Invoice/>' }),
      validateProfile: async () => ({ valid: true, profile: 'XRechnung-3.0.2' }),
      transmitPeppol: async (args) => ({ transmissionId: `peppol-${args.xmlHash}` }),
    });

    const res = await runXRechnung(TENANT_A, {
      invoiceId: 'DE-2026-01',
      leitwegId: '991-12345-67',
      currencyCode: 'EUR',
      lineNetAmounts: ['100.10', '200.20'],
      lineVatAmounts: ['19.02', '38.04'],
    });
    expect(res.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(res.output).toEqual({
      invoiceId: 'DE-2026-01',
      profile: 'XRechnung-3.0.2',
      transmissionId: 'peppol-h-357.36',
      netTotalDecimal: '300.30',
      vatTotalDecimal: '57.06',
      grossTotalDecimal: '357.36',
    });

    expect(await repo.findWorkflowById(TENANT_B, res.workflowId)).toBeNull();
    expect(await repo.listSteps(TENANT_B, res.workflowId)).toEqual([]);
  });

  it('paces heavy BullMQ bridge chunks with durable sleep and preserves backward-compatible adapters', async () => {
    const seen: number[] = [];
    const runHeavy = createHeavyQueueDurableBridge(engine, async ({ chunkIndex, recordIds }) => {
      seen.push(chunkIndex);
      return { processed: recordIds.length };
    });

    const t0 = new Date('2026-12-15T09:00:00Z');
    const r1 = await runHeavy(
      TENANT_A,
      { queueName: 'bulk-import', jobKey: 'J-1', recordIds: ['r1', 'r2', 'r3'], chunkSize: 2, paceDelayMs: 5000 },
      { now: () => t0 },
    );
    expect(r1.status).toBe(DurableWorkflowStatus.SLEEPING);
    expect(seen).toEqual([0]);

    const rec = await engine.recoverStaleWorkflows(TENANT_A, { now: () => new Date('2026-12-15T09:00:06Z') });
    expect(rec.recovered).toBe(1);
    expect(seen).toEqual([0, 1]);

    // Sanity check Wave 2 adapters remain functional
    const legacy = createXRechnungDispatchRunner(engine, {
      renderUblXml: async () => ({ xmlHash: 'x', xml: '<a/>' }),
      validateSchematron: async () => ({ valid: true, profile: 'XRechnung-3.0' }),
      dispatchPeppol: async () => ({ transmissionId: 'tx-1' }),
    });
    const lr = await legacy(TENANT_A, { invoiceId: 'L1', leitwegId: '991', totalMinorUnits: '100' });
    expect(lr.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(createMoadianSubmissionRunner).toBeDefined();
    expect(createHeavyQueueBatchRunner).toBeDefined();
  });
});
