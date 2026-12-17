import { TenantScope } from '../../../access/services/tenant-scope';
import { CompensationPersistenceStore, SagaCompensationEngine } from '../../compensation.engine';
import { DurableWorkflowResult } from '../../durable-workflow.types';
import { DurableWorkflowEngine } from '../../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from '../bridge-flag.util';
import { ComplianceSubmissionResult, CountryComplianceAdapter } from './compliance-adapter.contract';
import { resolveCompensationWorkflowUuid } from './workflow-uuid.util';

export type MalaysiaMyInvoisDocument = {
  documentCode: string;
  tin: string;
  issuedAtIso: string;
  lhdnUuid?: string;
  cancellationWindowHours?: number;
  /** Optional durable workflow UUID when invoking compensateDocument for an existing execution. */
  workflowId?: string;
  [key: string]: unknown;
};

export type MalaysiaMyInvoisResult = ComplianceSubmissionResult & {
  lhdnUuid: string;
  within72hCancelWindow: boolean;
};

/**
 * Checks whether `nowMs` (defaults to Date.now() in production callers when omitted)
 * falls within LHDN Malaysia's statutory 72-hour cancellation window starting at `issuedAtIso`.
 */
export function isWithinMyInvoisCancelWindow(
  issuedAtIso: string,
  nowMs: number = Date.now(),
  windowHours: number = 72,
): boolean {
  if (typeof issuedAtIso !== 'string' || issuedAtIso.trim().length === 0) {
    throw new Error('Invalid MyInvois issuedAtIso timestamp: empty value');
  }
  const issuedMs = new Date(issuedAtIso).getTime();
  if (!Number.isFinite(issuedMs)) {
    throw new Error(`Invalid MyInvois issuedAtIso timestamp: ${issuedAtIso}`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid MyInvois nowMs timestamp: ${String(nowMs)}`);
  }
  if (!Number.isFinite(windowHours) || windowHours <= 0) {
    throw new Error(`Invalid MyInvois cancellation windowHours: ${String(windowHours)}`);
  }
  const elapsedMs = nowMs - issuedMs;
  const maxMs = windowHours * 3_600_000;
  return elapsedMs >= 0 && elapsedMs <= maxMs;
}

/**
 * Creates the LHDN Malaysia MyInvois compliance adapter.
 *
 * Statutory 72-hour window behavior:
 * - Forward registration via `saga.registerDurable` does NOT throw when outside the 72h window
 *   (forward submission still reports `within72hCancelWindow: false`).
 * - The 72h check is enforced when compensation actually executes (`rollbackAll` / `compensateDocument`).
 *   If a long-running workflow fails after 72 hours have elapsed, LHDN disallows cancellation; the
 *   compensation handler throws so `SagaCompensationEngine` records `COMPENSATION_FAILED` and escalates
 *   to manual credit-note / DLQ handling instead of silently ignoring the legal constraint.
 */
export function createMalaysiaMyInvoisAdapter(
  engine: DurableWorkflowEngine,
  ops: {
    submitBatch: (doc: MalaysiaMyInvoisDocument) => Promise<{ lhdnUuid: string; accepted: boolean }>;
    cancelWithinWindow?: (lhdnUuid: string, reason: string) => Promise<void>;
    nowMs?: () => number;
    /** Durable TenantScope-backed store (pass DurableWorkflowCompensationsRepository in production). */
    compensationStore?: CompensationPersistenceStore;
    /** Explicit TenantScope for RLS-enforced compensation persistence. */
    tenantScope?: TenantScope;
  },
): CountryComplianceAdapter<MalaysiaMyInvoisDocument, MalaysiaMyInvoisResult> {
  return {
    jurisdiction: 'MY',
    standardName: 'LHDN Malaysia MyInvois (72h Cancellation Window)',
    submitDocument: async (tenantId: string, doc: MalaysiaMyInvoisDocument): Promise<MalaysiaMyInvoisResult> => {
      const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
      const nowFn = ops.nowMs ?? (() => Date.now());
      let activeWorkflowId = '';
      let lastResolvedUuid = '';
      let res: DurableWorkflowResult<MalaysiaMyInvoisResult>;
      try {
        res = await runDurableWorkflowWithRetry<MalaysiaMyInvoisDocument, MalaysiaMyInvoisResult>(
          engine,
          tenantId,
          'compliance.my.myinvois',
          `my-myinvois:${doc.documentCode}:${doc.tin}`,
          doc,
          async (ctx, input) => {
            const workflowUuid = resolveCompensationWorkflowUuid(
              ctx.workflowId,
              `${ctx.tenantId}:my-myinvois:${input.documentCode}:${input.tin}`,
            );
            activeWorkflowId = workflowUuid;
            const submitted = await ctx.step('my_lhdn_submit', () => ops.submitBatch(input));
            const boundUuid = submitted.lhdnUuid;
            const boundDocCode = input.documentCode;
            const boundIssuedAt = input.issuedAtIso;
            const boundWindowHours = input.cancellationWindowHours ?? 72;
            lastResolvedUuid = boundUuid;
            if (ops.cancelWithinWindow && boundUuid) {
              // Keyed by durable workflow UUID (matches durable_workflow_compensations.workflow_id uuid column).
              // Window enforcement occurs lazily at rollback execution time; outside 72h transitions to COMPENSATION_FAILED.
              await saga.registerDurable(ctx.tenantId, workflowUuid, 'my_lhdn_submit', async () => {
                const inWindow = isWithinMyInvoisCancelWindow(boundIssuedAt, nowFn(), boundWindowHours);
                if (!inWindow) {
                  throw new Error(
                    `MyInvois document ${boundDocCode} is outside the 72-hour cancellation window`,
                  );
                }
                await ops.cancelWithinWindow!(boundUuid, `void-within-72h:${boundDocCode}`);
              });
            }
            const inWindow = isWithinMyInvoisCancelWindow(boundIssuedAt, nowFn(), boundWindowHours);
            return {
              jurisdiction: 'MY',
              tenantId: ctx.tenantId,
              documentId: boundDocCode,
              accepted: submitted.accepted,
              referenceCode: boundUuid,
              lhdnUuid: boundUuid,
              within72hCancelWindow: inWindow,
            };
          },
          { maxAttempts: 3 },
        );
      } catch (err) {
        if (ops.cancelWithinWindow && saga.listRegistered().length > 0) {
          const reason = err instanceof Error ? err.message : String(err);
          const wfUuid = resolveCompensationWorkflowUuid(
            activeWorkflowId || doc.workflowId,
            `${tenantId}:my-myinvois:${doc.documentCode}:${doc.tin}`,
          );
          await saga.rollbackAll(tenantId, wfUuid, `workflow-error:${reason}`);
        }
        throw err;
      }
      if (res.output) return res.output;
      if (ops.cancelWithinWindow && saga.listRegistered().length > 0) {
        const wfUuid = resolveCompensationWorkflowUuid(
          activeWorkflowId || res.workflowId || doc.workflowId,
          `${tenantId}:my-myinvois:${doc.documentCode}:${doc.tin}`,
        );
        await saga.rollbackAll(tenantId, wfUuid, 'incomplete-workflow');
      }
      return {
        jurisdiction: 'MY',
        tenantId,
        documentId: doc.documentCode,
        accepted: false,
        referenceCode: doc.documentCode,
        lhdnUuid: lastResolvedUuid,
        within72hCancelWindow: false,
      };
    },
    compensateDocument: ops.cancelWithinWindow
      ? async (tenantId: string, doc: MalaysiaMyInvoisDocument, reason: string): Promise<void> => {
          const uuid = (doc.lhdnUuid ?? '').trim();
          const docCode = doc.documentCode;
          const issuedAtIso = doc.issuedAtIso;
          const windowHours = doc.cancellationWindowHours ?? 72;
          const nowFn = ops.nowMs ?? (() => Date.now());
          const wfUuid = resolveCompensationWorkflowUuid(
            doc.workflowId,
            `${tenantId}:my-myinvois:${doc.documentCode}:${doc.tin}`,
          );
          const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
          await saga.registerDurable(tenantId, wfUuid, 'my_cancel_72h', async () => {
            if (!uuid) {
              throw new Error(`Missing lhdnUuid for MyInvois document ${docCode}`);
            }
            const inWindow = isWithinMyInvoisCancelWindow(issuedAtIso, nowFn(), windowHours);
            if (!inWindow) {
              throw new Error(`MyInvois document ${docCode} is outside the 72-hour cancellation window`);
            }
            await ops.cancelWithinWindow!(uuid, reason);
          });
          await saga.rollbackAll(tenantId, wfUuid, reason);
        }
      : undefined,
  };
}
