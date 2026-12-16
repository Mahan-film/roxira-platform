import { CompensationPersistenceStore, SagaCompensationEngine } from '../../compensation.engine';
import { DurableWorkflowResult } from '../../durable-workflow.types';
import { DurableWorkflowEngine } from '../../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from '../bridge-flag.util';
import { ComplianceSubmissionResult, CountryComplianceAdapter } from './compliance-adapter.contract';

export type IranMoadianDocument = {
  invoiceId: string;
  taxId22: string;
  pattern: 1 | 2 | 3;
  grossDecimal: string;
  [key: string]: unknown;
};

export type IranMoadianResult = ComplianceSubmissionResult & {
  taxId22: string;
  fiscalReference?: string;
};

export function createIranMoadianAdapter(
  engine: DurableWorkflowEngine,
  ops: {
    sendPacket: (doc: IranMoadianDocument, attempt: number) => Promise<{ fiscalReference: string }>;
    pollReceipt: (taxId22: string) => Promise<'accepted' | 'pending'>;
    rollbackSubmission?: (doc: IranMoadianDocument, reason: string) => Promise<void>;
    compensationStore?: CompensationPersistenceStore;
  },
): CountryComplianceAdapter<IranMoadianDocument, IranMoadianResult> {
  return {
    jurisdiction: 'IR',
    standardName: 'Iran Tax Administration (Moadian)',
    submitDocument: async (tenantId: string, doc: IranMoadianDocument): Promise<IranMoadianResult> => {
      const saga = new SagaCompensationEngine(ops.compensationStore);
      let stepSucceeded = false;
      if (ops.rollbackSubmission) {
        saga.register('ir_send_packet', async () => {
          if (stepSucceeded) await ops.rollbackSubmission!(doc, `compensate:${doc.taxId22}`);
        });
        saga.register('ir_poll_receipt', async () => {
          if (stepSucceeded) await ops.rollbackSubmission!(doc, `compensate-poll:${doc.taxId22}`);
        });
      }
      const res: DurableWorkflowResult<IranMoadianResult> = await runDurableWorkflowWithRetry<
        IranMoadianDocument,
        IranMoadianResult
      >(
        engine,
        tenantId,
        'compliance.ir.moadian',
        `ir-moadian:${doc.invoiceId}:${doc.taxId22}`,
        doc,
        async (ctx, input) => {
          const sent = await ctx.step('ir_send_packet', () => ops.sendPacket(input, ctx.attemptCount));
          stepSucceeded = true;
          const receipt = await ctx.step('ir_poll_receipt', () => ops.pollReceipt(input.taxId22));
          return {
            jurisdiction: 'IR',
            tenantId: ctx.tenantId,
            documentId: input.invoiceId,
            taxId22: input.taxId22,
            fiscalReference: sent.fiscalReference,
            accepted: receipt === 'accepted',
            referenceCode: sent.fiscalReference,
          };
        },
        { maxAttempts: 3 },
      );
      if (res.output) return res.output;
      if (ops.rollbackSubmission) await saga.rollbackAll(tenantId, doc.invoiceId, 'workflow-incomplete');
      return {
        jurisdiction: 'IR',
        tenantId,
        documentId: doc.invoiceId,
        taxId22: doc.taxId22,
        accepted: false,
        referenceCode: doc.taxId22,
      };
    },
    compensateDocument: ops.rollbackSubmission
      ? async (tenantId: string, doc: IranMoadianDocument, reason: string): Promise<void> => {
          const saga = new SagaCompensationEngine(ops.compensationStore);
          saga.register('ir_rollback', () => ops.rollbackSubmission!(doc, reason));
          await saga.rollbackAll(tenantId, doc.invoiceId, reason);
        }
      : undefined,
  };
}
