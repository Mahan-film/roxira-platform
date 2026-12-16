import { SagaCompensationEngine } from '../../compensation.engine';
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

export function isWithinMyInvoisCancelWindow(issuedAtIso: string, nowMs: number, windowHours: number = 72): boolean {
  const issuedMs = new Date(issuedAtIso).getTime();
  if (!Number.isFinite(issuedMs)) throw new Error(`Invalid MyInvois issuedAtIso timestamp: ${issuedAtIso}`);
  const maxMs = Math.max(1, windowHours) * 3_600_000;
  return nowMs - issuedMs <= maxMs;
}

export function createMalaysiaMyInvoisAdapter(
  engine: DurableWorkflowEngine,
  ops: {
    submitBatch: (doc: MalaysiaMyInvoisDocument) => Promise<{ lhdnUuid: string; accepted: boolean }>;
    cancelWithinWindow?: (lhdnUuid: string, reason: string) => Promise<void>;
    nowMs?: () => number;
  },
): CountryComplianceAdapter<MalaysiaMyInvoisDocument, MalaysiaMyInvoisResult> {
  return {
    jurisdiction: 'MY',
    standardName: 'LHDN Malaysia MyInvois (72h Cancellation Window)',
    submitDocument: async (tenantId: string, doc: MalaysiaMyInvoisDocument): Promise<MalaysiaMyInvoisResult> => {
      const saga = new SagaCompensationEngine();
      const nowFn = ops.nowMs ?? (() => Date.now());
      let resolvedUuid = '';
      if (ops.cancelWithinWindow) {
        saga.register('my_lhdn_submit', async () => {
          if (resolvedUuid) {
            const inWindow = isWithinMyInvoisCancelWindow(doc.issuedAtIso, nowFn(), doc.cancellationWindowHours ?? 72);
            if (inWindow) await ops.cancelWithinWindow!(resolvedUuid, `void-within-72h:${doc.documentCode}`);
          }
        });
      }
      const res: DurableWorkflowResult<MalaysiaMyInvoisResult> = await runDurableWorkflowWithRetry<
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
          const inWindow = isWithinMyInvoisCancelWindow(input.issuedAtIso, nowFn(), input.cancellationWindowHours ?? 72);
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
      if (res.output) return res.output;
      if (ops.cancelWithinWindow) await saga.rollbackAll(tenantId, doc.documentCode, 'incomplete-workflow');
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
          const uuid = doc.lhdnUuid ?? '';
          if (!uuid) throw new Error(`Missing lhdnUuid for MyInvois document ${doc.documentCode}`);
          const nowFn = ops.nowMs ?? (() => Date.now());
          const inWindow = isWithinMyInvoisCancelWindow(doc.issuedAtIso, nowFn(), doc.cancellationWindowHours ?? 72);
          if (!inWindow) throw new Error(`MyInvois document ${doc.documentCode} is outside the 72-hour cancellation window`);
          const saga = new SagaCompensationEngine();
          saga.register('my_cancel_72h', () => ops.cancelWithinWindow!(uuid, reason));
          await saga.rollbackAll(tenantId, doc.documentCode, reason);
        }
      : undefined,
  };
}
