import { TenantScope } from '../../../access/services/tenant-scope';
import { CompensationPersistenceStore, SagaCompensationEngine } from '../../compensation.engine';
import { DurableWorkflowResult } from '../../durable-workflow.types';
import { DurableWorkflowEngine } from '../../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from '../bridge-flag.util';
import { ComplianceSubmissionResult, CountryComplianceAdapter } from './compliance-adapter.contract';

export type MalaysiaMyInvoisDocument = {
  documentCode: string;
  tin: string;
  issuedAtIso: string;
  lhdnUuid?: string;
  cancellationWindowHours?: number;
  [key: string]: unknown;
};

export type MalaysiaMyInvoisResult = ComplianceSubmissionResult & {
  lhdnUuid: string;
  within72hCancelWindow: boolean;
};

/**
 * Checks whether `nowMs` (defaults to Date.now() in production callers when omitted)
 * falls within LHDN Malaysia's cancellation window starting at `issuedAtIso`.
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

export function createMalaysiaMyInvoisAdapter(
  engine: DurableWorkflowEngine,
  ops: {
    submitBatch: (doc: MalaysiaMyInvoisDocument) => Promise<{ lhdnUuid: string; accepted: boolean }>;
    cancelWithinWindow?: (lhdnUuid: string, reason: string) => Promise<void>;
    nowMs?: () => number;
    compensationStore?: CompensationPersistenceStore;
    tenantScope?: TenantScope;
  },
): CountryComplianceAdapter<MalaysiaMyInvoisDocument, MalaysiaMyInvoisResult> {
  return {
    jurisdiction: 'MY',
    standardName: 'LHDN Malaysia MyInvois (72h Cancellation Window)',
    submitDocument: async (tenantId: string, doc: MalaysiaMyInvoisDocument): Promise<MalaysiaMyInvoisResult> => {
      const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
      const nowFn = ops.nowMs ?? (() => Date.now());
      let resolvedUuid = '';
      let compensationRegistered = false;
      let res: DurableWorkflowResult<MalaysiaMyInvoisResult>;
      try {
        res = await runDurableWorkflowWithRetry<
        MalaysiaMyInvoisDocument,
        MalaysiaMyInvoisResult
      >(
        engine,
        tenantId,
        'compliance.my.myinvois',
        `my-myinvois:${doc.documentCode}:${doc.tin}`,
        doc,
        async (ctx, input) => {
          const submitted = await ctx.step('my_lhdn_submit', () => ops.submitBatch(input));
          resolvedUuid = submitted.lhdnUuid;
          if (ops.cancelWithinWindow && resolvedUuid && !compensationRegistered) {
            compensationRegistered = true;
            const boundUuid = resolvedUuid;
            await saga.registerDurable(ctx.tenantId, input.documentCode, 'my_lhdn_submit', async () => {
              const inWindow = isWithinMyInvoisCancelWindow(
                input.issuedAtIso,
                nowFn(),
                input.cancellationWindowHours ?? 72,
              );
              if (!inWindow) {
                throw new Error(
                  `MyInvois document ${input.documentCode} is outside the 72-hour cancellation window`,
                );
              }
              await ops.cancelWithinWindow!(boundUuid, `void-within-72h:${input.documentCode}`);
            });
          }
          const inWindow = isWithinMyInvoisCancelWindow(
            input.issuedAtIso,
            nowFn(),
            input.cancellationWindowHours ?? 72,
          );
          return {
            jurisdiction: 'MY',
            tenantId: ctx.tenantId,
            documentId: input.documentCode,
            accepted: submitted.accepted,
            referenceCode: submitted.lhdnUuid,
            lhdnUuid: submitted.lhdnUuid,
            within72hCancelWindow: inWindow,
          };
        },
        { maxAttempts: 3 },
      );
      } catch (err) {
        if (ops.cancelWithinWindow && compensationRegistered) {
          const reason = err instanceof Error ? err.message : String(err);
          await saga.rollbackAll(tenantId, doc.documentCode, `workflow-error:${reason}`);
        }
        throw err;
      }
      if (res.output) return res.output;
      if (ops.cancelWithinWindow && compensationRegistered) {
        await saga.rollbackAll(tenantId, doc.documentCode, 'incomplete-workflow');
      }
      return {
        jurisdiction: 'MY',
        tenantId,
        documentId: doc.documentCode,
        accepted: false,
        referenceCode: doc.documentCode,
        lhdnUuid: resolvedUuid,
        within72hCancelWindow: false,
      };
    },
    compensateDocument: ops.cancelWithinWindow
      ? async (tenantId: string, doc: MalaysiaMyInvoisDocument, reason: string): Promise<void> => {
          const uuid = (doc.lhdnUuid ?? '').trim();
          const nowFn = ops.nowMs ?? (() => Date.now());
          const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
          await saga.registerDurable(tenantId, doc.documentCode, 'my_cancel_72h', async () => {
            if (!uuid) {
              throw new Error(`Missing lhdnUuid for MyInvois document ${doc.documentCode}`);
            }
            const inWindow = isWithinMyInvoisCancelWindow(
              doc.issuedAtIso,
              nowFn(),
              doc.cancellationWindowHours ?? 72,
            );
            if (!inWindow) {
              throw new Error(`MyInvois document ${doc.documentCode} is outside the 72-hour cancellation window`);
            }
            await ops.cancelWithinWindow!(uuid, reason);
          });
          await saga.rollbackAll(tenantId, doc.documentCode, reason);
        }
      : undefined,
  };
}
