import 'reflect-metadata';
import { DataSource, EntityManager } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import {
  createHeavyQueueBatchRunner,
  createMoadianSubmissionRunner,
  createXRechnungDispatchRunner,
} from './adapters/critical-workflows';
import { DurableStepContext, DurableWorkflowStatus } from './durable-workflow.types';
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
                string,
                string,
                string,
                string,
                string,
                number,
                string,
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

            if (normalized.startsWith('SELECT id, tenant_id, workflow_name') && normalized.includes('attempt_count < max_attempts')) {
              const [tenantId, nowIso, limit] = params as [string, string, number];
              return this.workflows
                .filter((w) => {
                  if (w.tenant_id !== rlsTenant || w.tenant_id !== tenantId) return false;
                  if (w.attempt_count >= w.max_attempts) return false;
                  if (w.status === 'PENDING' || w.status === 'FAILED') return true;
                  return w.status === 'RUNNING' && w.lease_expires_at !== null && w.lease_expires_at <= nowIso;
                })
                .sort((a, b) => a.created_at.localeCompare(b.created_at))
                .slice(0, limit)
                .map((w) => ({ ...w }));
            }

            if (normalized.startsWith("UPDATE durable_workflows SET status = 'RUNNING'")) {
              const [tenantId, id, leaseOwner, leaseExpiresIso, nowIso] = params as [
                string,
                string,
                string,
                string,
                string,
              ];
              const row = this.workflows.find(
                (w) =>
                  w.tenant_id === rlsTenant &&
                  w.tenant_id === tenantId &&
                  w.id === id &&
                  ['PENDING', 'RUNNING', 'FAILED'].includes(w.status) &&
                  (w.lease_expires_at === null || w.lease_expires_at <= nowIso || w.lease_owner === leaseOwner) &&
                  w.attempt_count < w.max_attempts,
              );
              if (!row) return [];
              row.status = 'RUNNING';
              row.attempt_count += 1;
              row.lease_owner = leaseOwner;
              row.lease_expires_at = leaseExpiresIso;
              row.started_at = row.started_at ?? nowIso;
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
              row.updated_at = nowIso;
              return [{ ...row }];
            }

            if (normalized.startsWith('SELECT id, tenant_id, workflow_id, step_key') && normalized.includes('step_key = $3')) {
              const [tenantId, workflowId, stepKey] = params as [string, string, string];
              return this.steps
                .filter(
                  (s) =>
                    s.tenant_id === rlsTenant &&
                    s.tenant_id === tenantId &&
                    s.workflow_id === workflowId &&
                    s.step_key === stepKey,
                )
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
              const [id, tenantId, workflowId, stepKey, stepIndex, nowIso] = params as [
                string,
                string,
                string,
                string,
                number,
                string,
              ];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find(
                (s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey,
              );
              if (row) {
                row.status = 'RUNNING';
                row.attempt_count += 1;
                row.error_message = null;
                row.updated_at = nowIso;
              } else {
                row = {
                  id,
                  tenant_id: tenantId,
                  workflow_id: workflowId,
                  step_key: stepKey,
                  step_index: stepIndex,
                  status: 'RUNNING',
                  output_json: null,
                  error_message: null,
                  attempt_count: 1,
                  started_at: nowIso,
                  completed_at: null,
                  created_at: nowIso,
                  updated_at: nowIso,
                };
                this.steps.push(row);
              }
              return [{ ...row }];
            }

            if (normalized.startsWith('INSERT INTO durable_workflow_steps') && normalized.includes("'COMPLETED'")) {
              const [id, tenantId, workflowId, stepKey, stepIndex, outputStr, nowIso] = params as [
                string,
                string,
                string,
                string,
                number,
                string,
                string,
              ];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find(
                (s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey,
              );
              if (row) {
                row.status = 'COMPLETED';
                row.output_json = JSON.parse(outputStr);
                row.error_message = null;
                row.completed_at = nowIso;
                row.updated_at = nowIso;
              } else {
                row = {
                  id,
                  tenant_id: tenantId,
                  workflow_id: workflowId,
                  step_key: stepKey,
                  step_index: stepIndex,
                  status: 'COMPLETED',
                  output_json: JSON.parse(outputStr),
                  error_message: null,
                  attempt_count: 1,
                  started_at: nowIso,
                  completed_at: nowIso,
                  created_at: nowIso,
                  updated_at: nowIso,
                };
                this.steps.push(row);
              }
              return [{ ...row }];
            }

            if (normalized.startsWith('INSERT INTO durable_workflow_steps') && normalized.includes("'FAILED'")) {
              const [id, tenantId, workflowId, stepKey, stepIndex, errMsg, nowIso] = params as [
                string,
                string,
                string,
                string,
                number,
                string,
                string,
              ];
              if (tenantId !== rlsTenant) throw new Error('RLS WITH CHECK violation on durable_workflow_steps');
              let row = this.steps.find(
                (s) => s.tenant_id === rlsTenant && s.workflow_id === workflowId && s.step_key === stepKey,
              );
              if (row) {
                row.status = 'FAILED';
                row.error_message = errMsg;
                row.updated_at = nowIso;
              } else {
                row = {
                  id,
                  tenant_id: tenantId,
                  workflow_id: workflowId,
                  step_key: stepKey,
                  step_index: stepIndex,
                  status: 'FAILED',
                  output_json: null,
                  error_message: errMsg,
                  attempt_count: 1,
                  started_at: nowIso,
                  completed_at: null,
                  created_at: nowIso,
                  updated_at: nowIso,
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

describe('DurableWorkflowEngine (F2 — PostgreSQL + TenantScope RLS)', () => {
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
      const b = await ctx.step('step_b', async () => {
        stepCalls += 1;
        return { done: `${a.prepared}:ok` };
      });
      return b;
    };

    const first = await engine.startOrResume(TENANT_A, 'test.wf', 'idem-1', { invoiceId: 'INV-1' }, handler);
    expect(first.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(first.replayed).toBe(false);
    expect(first.stepsExecuted).toBe(2);
    expect(first.output).toEqual({ done: 'INV-1:ok' });

    const second = await engine.startOrResume(TENANT_A, 'test.wf', 'idem-1', { invoiceId: 'INV-1' }, handler);
    expect(second.workflowId).toBe(first.workflowId);
    expect(second.replayed).toBe(true);
    expect(second.output).toEqual({ done: 'INV-1:ok' });
    expect(stepCalls).toBe(2);
    expect(db.setConfigCalls).toBeGreaterThan(0);
  });

  it('recovers crashed workflow after lease expiry without re-executing completed checkpoints (Moadian)', async () => {
    let signCalls = 0;
    let submitCalls = 0;
    let pollCalls = 0;
    let remainingOutageAttempts = 3; // exhausts 1 initial + 2 step retries

    const runMoadian = createMoadianSubmissionRunner(engine, {
      signPayload: async (inp) => {
        signCalls += 1;
        return { signedPacket: `sig:${inp.invoiceId}`, uid: 'uid-1' };
      },
      submitPacket: async () => {
        submitCalls += 1;
        return { referenceNumber: 'REF-1405-01' };
      },
      pollReceipt: async (ref) => {
        pollCalls += 1;
        if (remainingOutageAttempts > 0) {
          remainingOutageAttempts -= 1;
          throw new Error('simulated worker crash while polling Moadian');
        }
        return { status: 'SUCCESS', taxCode: `TAX-${ref}` };
      },
    });

    const t0 = new Date('2026-12-14T10:00:00Z');
    await expect(
      runMoadian(
        TENANT_A,
        { invoiceId: 'INV-405', taxId: 'T1', totalMinorUnits: '15000000' },
        { now: () => t0, leaseTtlMs: 30_000 },
      ),
    ).rejects.toThrow('simulated worker crash');

    expect(signCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBe(3);

    db.workflows[0].status = 'RUNNING';
    db.workflows[0].lease_expires_at = new Date('2026-12-14T10:00:30Z').toISOString();

    const tAfterLease = new Date('2026-12-14T10:02:00Z');
    const summary = await engine.recoverStaleWorkflows(TENANT_A, { now: () => tAfterLease });
    expect(summary.recovered).toBe(1);
    expect(summary.failed).toBe(0);

    expect(signCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBe(4);

    const saved = await repo.findWorkflowById(TENANT_A, db.workflows[0].id);
    expect(saved?.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(saved?.outputJson).toEqual({
      invoiceId: 'INV-405',
      referenceNumber: 'REF-1405-01',
      taxCode: 'TAX-REF-1405-01',
      receiptStatus: 'SUCCESS',
    });
  });

  it('enforces strict TenantScope RLS isolation between Tenant A and Tenant B', async () => {
    const runXRechnung = createXRechnungDispatchRunner(engine, {
      renderUblXml: async (inp) => ({ xmlHash: `h-${inp.invoiceId}`, xml: '<Invoice/>' }),
      validateSchematron: async () => ({ valid: true, profile: 'XRechnung-3.0' }),
      dispatchPeppol: async (p) => ({ transmissionId: `peppol-${p.xmlHash}` }),
    });

    const resA = await runXRechnung(TENANT_A, {
      invoiceId: 'DE-9001',
      leitwegId: '991-12345-67',
      totalMinorUnits: '49900',
    });
    expect(resA.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(resA.output.transmissionId).toBe('peppol-h-DE-9001');

    expect(await repo.findWorkflowById(TENANT_B, resA.workflowId)).toBeNull();
    expect(await repo.listSteps(TENANT_B, resA.workflowId)).toEqual([]);

    await expect(repo.findWorkflowById('not-a-uuid', resA.workflowId)).rejects.toThrow(
      'TenantScope needs a valid tenant id',
    );
  });

  it('resumes heavy queue batch from the exact failing chunk without duplicating earlier chunks', async () => {
    const executedChunks: number[] = [];
    let failChunk2Once = true;

    const runBatch = createHeavyQueueBatchRunner(engine, async (chunkIndex, items) => {
      executedChunks.push(chunkIndex);
      if (chunkIndex === 2 && failChunk2Once) {
        failChunk2Once = false;
        throw new Error('OOM on chunk 2');
      }
      return { count: items.length };
    });

    await expect(
      runBatch(TENANT_A, { batchId: 'B-99', items: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], chunkSize: 2 }),
    ).rejects.toThrow('OOM on chunk 2');

    expect(executedChunks).toEqual([0, 1, 2]);

    const recovered = await engine.recoverStaleWorkflows(TENANT_A);
    expect(recovered.recovered).toBe(1);
    expect(executedChunks).toEqual([0, 1, 2, 2, 3]);
  });
});
