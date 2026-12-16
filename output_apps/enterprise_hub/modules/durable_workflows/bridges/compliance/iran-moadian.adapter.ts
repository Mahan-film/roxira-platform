import { TenantScope } from '../../../access/services/tenant-scope';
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
    tenantScope?: TenantScope;
  },
): CountryComplianceAdapter<IranMoadianDocument, IranMoadianResult> {
  return {
    jurisdiction: 'IR',
    standardName: 'Iran Tax Administration (Moadian)',
    submitDocument: async (tenantId: string, doc: IranMoadianDocument): Promise<IranMoadianResult> => {
      const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
      let compensationRegistered = false;
      let res: DurableWorkflowResult<IranMoadianResult>;
      try {
        res = await runDurableWorkflowWithRetry<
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
          if (ops.rollbackSubmission && !compensationRegistered) {
            compensationRegistered = true;
            await saga.registerDurable(ctx.tenantId, input.invoiceId, 'ir_send_packet', async () => {
              await ops.rollbackSubmission!(input, `compensate:${input.taxId22}:${sent.fiscalReference}`);
            });
          }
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
      } catch (err) {
        if (ops.rollbackSubmission && compensationRegistered) {
          const reason = err instanceof Error ? err.message : String(err);
          await saga.rollbackAll(tenantId, doc.invoiceId, `workflow-error:${reason}`);
        }
        throw err;
      }
      if (res.output) return res.output;
      if (ops.rollbackSubmission && compensationRegistered) {
        await saga.rollbackAll(tenantId, doc.invoiceId, 'workflow-incomplete');
      }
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
          const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
          await saga.registerDurable(tenantId, doc.invoiceId, 'ir_rollback', () =>
            ops.rollbackSubmission!(doc, reason),
          );
          await saga.rollbackAll(tenantId, doc.invoiceId, reason);
        }
      : undefined,
  };
}
