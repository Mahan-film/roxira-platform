import 'reflect-metadata';
import { Job } from 'bullmq';
import { DataSource, EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import { DAMAGES_BULK_JOB_NAME } from '../../damages/constants/damages.constants';
import { CreateDamageCalculationDto } from '../../damages/dto/create-damage-calculation.dto';
import { DamageCalculationMethod } from '../../damages/enums/calculation-method.enum';
import { DamagesQueueProcessor } from '../../damages/processors/damages-queue.processor';
import { DamagesService } from '../../damages/services/damages.service';
import { BulkImportProcessor } from '../../data_import/bulk/bulk-import.processor';
import { BulkImportRunner } from '../../data_import/bulk/bulk-import.runner';
import { BulkImportService } from '../../data_import/bulk/bulk-import.service';
import { BulkPostService } from '../../data_import/bulk/bulk-post.service';
import { BULK_RUN_JOB } from '../../data_import/bulk/bulk.constants';
import { MOADIAN_SEND_JOB } from '../../tax_compliance/constants/moadian.constants';
import { MoadianProcessor } from '../../tax_compliance/processors/moadian.processor';
import { MoadianJobData, MoadianService } from '../../tax_compliance/services/moadian.service';
import { DurableWorkflowStatus, NonRetryableWorkflowError } from '../durable-workflow.types';
import { DurableWorkflowsRepository } from '../repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';
import {
  DURABLE_WORKFLOWS_BRIDGE_ENV,
  isDurableWorkflowsBridgeEnabled,
} from './bridge-flag.util';
import { executeBulkImportJobDurably } from './bulk-import-durable.bridge';
import { executeDamagesBatchDurably } from './damages-durable.bridge';
import { executeMoadianJobDurably } from './moadian-durable.bridge';

const TENANT_1 = '11111111-1111-4111-8111-111111111111';

type WfRow = {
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
};

type StepRow = {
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
};

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function createHarnessEngine() {
  const workflows: WfRow[] = [];
  const steps: StepRow[] = [];

  const ds = {
    transaction: async <T>(cb: (m: EntityManager) => Promise<T>): Promise<T> => {
      let activeTenant: string | null = null;
      const manager = {
        queryRunner: { data: {} },
        query: async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
          const q = sql.replace(/\s+/g, ' ').trim();
          if (q.startsWith("SELECT set_config('app.tenant_id'")) {
            activeTenant = String(params[0]);
            return [{ set_config: activeTenant }];
          }
          if (q.startsWith('INSERT INTO durable_workflows')) {
            const [id, tid, wfName, idemKey, inp, maxAtt, nowIso] = params as [
              string, string, string, string, string, number, string,
            ];
            if (!workflows.find((w) => w.tenant_id === tid && w.workflow_name === wfName && w.idempotency_key === idemKey)) {
              workflows.push({
                id, tenant_id: tid, workflow_name: wfName, idempotency_key: idemKey,
                status: 'PENDING', input_json: safeJsonParse<Record<string, unknown>>(inp, {}), output_json: null, error_message: null,
                attempt_count: 0, max_attempts: maxAtt, lease_owner: null, lease_expires_at: null,
                wakeup_at: null, waiting_event_key: null, dead_lettered_at: null, dead_letter_reason: null,
                started_at: null, completed_at: null, created_at: nowIso, updated_at: nowIso,
              });
            }
            return [];
          }
          if (q.startsWith('SELECT') && q.includes('FROM durable_workflows') && q.includes('idempotency_key = $3')) {
            const [tid, wfName, idemKey] = params as [string, string, string];
            return workflows.filter((w) => w.tenant_id === tid && w.workflow_name === wfName && w.idempotency_key === idemKey).slice(0, 1).map((w) => ({ ...w }));
          }
          if (q.startsWith('SELECT') && q.includes('FROM durable_workflows') && q.includes('AND id = $2')) {
            const [tid, id] = params as [string, string];
            return workflows.filter((w) => w.tenant_id === tid && w.id === id).slice(0, 1).map((w) => ({ ...w }));
          }
          if (q.startsWith('SELECT') && q.includes("status = 'DEAD_LETTER'")) {
            const [tid, lim] = params as [string, number];
            return workflows.filter((w) => w.tenant_id === tid && w.status === 'DEAD_LETTER').slice(0, lim).map((w) => ({ ...w }));
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'RUNNING'")) {
            const [tid, id, owner, expIso, nowIso] = params as [string, string, string, string, string];
            const row = workflows.find((w) => w.tenant_id === tid && w.id === id && w.attempt_count < w.max_attempts);
            if (!row) return [];
            row.status = 'RUNNING';
            row.attempt_count += 1;
            row.lease_owner = owner;
            row.lease_expires_at = expIso;
            row.started_at = row.started_at ?? nowIso;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'COMPLETED'")) {
            const [tid, id, outStr, nowIso] = params as [string, string, string, string];
            const row = workflows.find((w) => w.tenant_id === tid && w.id === id);
            if (!row) return [];
            row.status = 'COMPLETED';
            row.output_json = safeJsonParse<Record<string, unknown> | null>(outStr, null);
            row.completed_at = nowIso;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'FAILED'")) {
            const [tid, id, errMsg, nowIso] = params as [string, string, string, string];
            const row = workflows.find((w) => w.tenant_id === tid && w.id === id);
            if (!row) return [];
            row.status = 'FAILED';
            row.error_message = errMsg;
            row.updated_at = nowIso;
            return [{ ...row }];
          }
          if (q.startsWith("UPDATE durable_workflows SET status = 'DEAD_LETTER'")) {
            const [tid, id, reason, nowIso] = params as [string, string, string, string];
            const row = workflows.find((w) => w.tenant_id === tid && w.id === id);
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
            const row = workflows.find((w) => w.tenant_id === tid && w.id === id && w.status === 'DEAD_LETTER');
            if (!row) return [];
            row.status = 'PENDING';
            row.max_attempts = Math.max(row.max_attempts ?? 0, row.attempt_count) + addAtt;
            row.dead_lettered_at = null;
            row.dead_letter_reason = null;
            row.error_message = null;
            row.lease_owner = null;
            row.lease_expires_at = null;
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
              row.attempt_count += 1;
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
              row.output_json = safeJsonParse<Record<string, unknown> | null>(outStr, null);
              row.error_message = null;
              row.completed_at = nowIso;
              row.updated_at = nowIso;
            } else {
              row = {
                id, tenant_id: tid, workflow_id: wfId, step_key: sKey, step_index: sIdx,
                status: 'COMPLETED', output_json: safeJsonParse<Record<string, unknown> | null>(outStr, null), error_message: null, attempt_count: 1,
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
          throw new Error('Unexpected SQL query in bridge test harness');
        },
      } as unknown as EntityManager;
      return cb(manager);
    },
  };

  const repo = new DurableWorkflowsRepository(new TenantScope(ds as unknown as DataSource));
  const engine = new DurableWorkflowEngine(repo);
  return { engine, repo, workflows };
}

describe('Durable Processor Bridges (Wave 6 — Flag-Off, Idempotency/Recovery & DLQ)', () => {
  const prevFlag = process.env[DURABLE_WORKFLOWS_BRIDGE_ENV];

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env[DURABLE_WORKFLOWS_BRIDGE_ENV];
    } else {
      process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = prevFlag;
    }
  });

  it('keeps DURABLE_WORKFLOWS_BRIDGE_ENABLED off by default (zero-change)', () => {
    delete process.env[DURABLE_WORKFLOWS_BRIDGE_ENV];
    expect(isDurableWorkflowsBridgeEnabled()).toBe(false);
    process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = '0';
    expect(isDurableWorkflowsBridgeEnabled()).toBe(false);
    process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = '1';
    expect(isDurableWorkflowsBridgeEnabled()).toBe(true);
  });

  it('executes Moadian bridge durably, keeps idempotency stable across attemptsMade, moves non-retryable & unknown jobs to DLQ', async () => {
    const { engine } = createHarnessEngine();
    let syncCalls = 0;

    const okRes = await executeMoadianJobDurably(
      {
        engine,
        onSyncStatus: async () => {
          syncCalls += 1;
          return { checked: 2, updated: 1, retried: 0 };
        },
      },
      TENANT_1,
      {
        jobName: 'sync-moadian-status',
        data: { tenantId: TENANT_1, submissionId: 'SUB-1' },
        isFinalAttempt: false,
        attemptsMade: 0,
      },
    );
    expect(okRes.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(okRes.output).toEqual({ outcome: 'done' });
    expect(syncCalls).toBe(1);

    const replayRes = await executeMoadianJobDurably(
      {
        engine,
        onSyncStatus: async () => {
          syncCalls += 1;
          return { checked: 2, updated: 1, retried: 0 };
        },
      },
      TENANT_1,
      {
        jobName: 'sync-moadian-status',
        data: { tenantId: TENANT_1, submissionId: 'SUB-1' },
        isFinalAttempt: true,
        attemptsMade: 2,
      },
    );
    expect(replayRes.replayed).toBe(true);
    expect(syncCalls).toBe(1);

    let sendCalls = 0;
    await expect(
      executeMoadianJobDurably(
        {
          engine,
          onSend: async () => {
            sendCalls += 1;
            throw new NonRetryableWorkflowError('invalid tax signing key');
          },
          maxAttempts: 3,
        },
        TENANT_1,
        {
          jobName: 'send-moadian-invoice',
          data: { tenantId: TENANT_1, submissionId: 'SUB-BAD' },
          isFinalAttempt: true,
          attemptsMade: 0,
        },
      ),
    ).rejects.toThrow('invalid tax signing key');
    expect(sendCalls).toBe(1);

    const dlq = await engine.listDeadLetters(TENANT_1);
    const badEntry = dlq.find((w) => w.idempotencyKey === 'moadian:send-moadian-invoice:SUB-BAD');
    expect(badEntry).toBeDefined();
    expect(badEntry!.status).toBe(DurableWorkflowStatus.DEAD_LETTER);
    expect(badEntry!.deadLetterReason).toContain('invalid tax signing key');

    await expect(
      executeMoadianJobDurably(
        {
          engine,
          onSend: async () => 'done',
        },
        TENANT_1,
        {
          jobName: 'send-moadian-invoice',
          data: { tenantId: TENANT_1, submissionId: 'SUB-BAD' },
          isFinalAttempt: true,
          attemptsMade: 1,
        },
      ),
    ).rejects.toThrow('is in DEAD_LETTER');

    await expect(
      executeMoadianJobDurably(
        { engine },
        TENANT_1,
        {
          jobName: 'unknown-moadian-op',
          data: { tenantId: TENANT_1, submissionId: 'SUB-UNK' },
          isFinalAttempt: true,
          attemptsMade: 0,
        },
      ),
    ).rejects.toThrow('Unknown Moadian job name');
  });

  it('executes BulkImport bridge with step checkpoints and moves exhausted failures to DLQ', async () => {
    process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = '1';
    const { engine } = createHarnessEngine();
    let postCalls = 0;

    const res = await executeBulkImportJobDurably(
      {
        engine,
        onPost: async () => {
          postCalls += 1;
          return { posted: 4 };
        },
      },
      TENANT_1,
      {
        jobName: 'bulk-import-post',
        jobId: 'JOB-10',
        finalAttempt: true,
        tables: [],
        batchId: 'B-1',
      },
    );
    expect(res.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(postCalls).toBe(1);

    await expect(
      executeBulkImportJobDurably(
        {
          engine,
          onRun: async () => {
            throw new Error('corrupt CSV chunk');
          },
          maxAttempts: 2,
        },
        TENANT_1,
        {
          jobName: 'bulk-import-run',
          jobId: 'JOB-FAIL',
          finalAttempt: true,
          batchId: 'B-2',
        },
      ),
    ).rejects.toThrow('corrupt CSV chunk');

    const dlq = await engine.listDeadLetters(TENANT_1);
    expect(dlq.some((w) => w.idempotencyKey === 'bulk:bulk-import-run:JOB-FAIL:B-2' && w.status === DurableWorkflowStatus.DEAD_LETTER)).toBe(true);
  });

  it('refuses BulkImport and Damages bridge execution when flag is disabled (fail-closed)', async () => {
    delete process.env[DURABLE_WORKFLOWS_BRIDGE_ENV];
    const { engine } = createHarnessEngine();

    await expect(
      executeBulkImportJobDurably(
        { engine, onRun: async () => ({ ok: true }) },
        TENANT_1,
        { jobName: 'bulk-import-run', jobId: 'JOB-OFF', finalAttempt: true },
      ),
    ).rejects.toThrow('disabled');

    await expect(
      executeDamagesBatchDurably(
        { engine, calculateOne: async () => ({ ok: true }) },
        TENANT_1,
        { batchKey: 'DMG-OFF', items: [] },
      ),
    ).rejects.toThrow('disabled');
  });

  it('executes Damages bridge per-item durably and increments failed without aborting batch', async () => {
    process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = '1';
    const { engine } = createHarnessEngine();
    const calculated: string[] = [];

    const items: CreateDamageCalculationDto[] = [
      {
        contractReferenceNumber: 'C-1',
        principalAmount: 1000,
        dueDate: '2024-01-15',
        paymentDate: '2024-11-20',
        calculationMethod: DamageCalculationMethod.ANNUAL_RATE,
      },
      {
        contractReferenceNumber: 'C-2',
        principalAmount: 2000,
        dueDate: '2024-01-15',
        paymentDate: '2024-11-20',
        calculationMethod: DamageCalculationMethod.ANNUAL_RATE,
      },
    ];

    const first = await executeDamagesBatchDurably(
      {
        engine,
        calculateOne: async (_tid, item) => {
          const ref = (item as { contractReferenceNumber?: string }).contractReferenceNumber;
          if (ref === 'C-2') {
            throw new Error('single-item damages error');
          }
          if (ref) calculated.push(ref);
          return { ok: true };
        },
        maxAttempts: 1,
      },
      TENANT_1,
      { batchKey: 'DMG-1', items },
    );

    expect(first.status).toBe(DurableWorkflowStatus.COMPLETED);
    expect(first.output).toEqual({ processed: 1, failed: 1 });
    expect(calculated).toEqual(['C-1']);

    const replayed = await executeDamagesBatchDurably(
      {
        engine,
        calculateOne: async (_tid, item) => {
          const ref = (item as { contractReferenceNumber?: string }).contractReferenceNumber;
          if (ref) calculated.push(ref);
          return { ok: true };
        },
        maxAttempts: 1,
      },
      TENANT_1,
      { batchKey: 'DMG-1', items },
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.output).toEqual({ processed: 1, failed: 1 });
    expect(calculated).toEqual(['C-1']);
  });

  it('enforces fail-closed tenantId/submissionId/jobId/empty-items guards in processors even when bridge flag is enabled', async () => {
    process.env[DURABLE_WORKFLOWS_BRIDGE_ENV] = '1';
    const { engine, workflows } = createHarnessEngine();

    const moProc = new MoadianProcessor({} as MoadianService, undefined, engine);
    const moOut = await moProc.process({
      name: MOADIAN_SEND_JOB,
      data: { tenantId: TENANT_1, submissionId: '   ' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as unknown as Job<MoadianJobData>);
    expect(moOut).toEqual({ outcome: 'rejected' });
    expect(workflows).toHaveLength(0);

    const bkProc = new BulkImportProcessor(
      {} as BulkImportRunner,
      {} as BulkPostService,
      {} as BulkImportService,
      engine,
    );
    const bkOut = await bkProc.process({
      name: BULK_RUN_JOB,
      data: { tenantId: '   ', jobId: 'JOB-1' },
      attemptsMade: 0,
      opts: { attempts: 1 },
    } as unknown as Job);
    expect(bkOut).toEqual({ ok: false });
    expect(workflows).toHaveLength(0);

    const dmProc = new DamagesQueueProcessor({} as DamagesService, engine);
    const dmOut = await dmProc.process({
      id: 'job-empty-1',
      name: DAMAGES_BULK_JOB_NAME,
      data: { tenantId: TENANT_1, items: [] },
    } as unknown as Job<{ tenantId: string; items: never[] }>);
    expect(dmOut).toEqual({ processed: 0, failed: 0 });
    expect(workflows).toHaveLength(0);
  });
});
