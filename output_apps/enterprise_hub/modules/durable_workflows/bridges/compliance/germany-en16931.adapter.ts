import { TenantScope } from '../../../access/services/tenant-scope';
import { CompensationPersistenceStore, SagaCompensationEngine } from '../../compensation.engine';
import { DurableWorkflowResult } from '../../durable-workflow.types';
import { DurableWorkflowEngine } from '../../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from '../bridge-flag.util';
import { ComplianceSubmissionResult, CountryComplianceAdapter } from './compliance-adapter.contract';

export type GermanyEn16931Document = {
  invoiceNumber: string;
  leitwegId: string;
  format: 'XRechnung' | 'ZUGFeRD';
  grossEurDecimal: string;
  peppolTransmissionId?: string;
  [key: string]: unknown;
};

export type GermanyEn16931Result = ComplianceSubmissionResult & {
  peppolTransmissionId: string;
  tseSignatureCounter: string;
};

export function createGermanyEn16931Adapter(
  engine: DurableWorkflowEngine,
  ops: {
    signCloudTse: (doc: GermanyEn16931Document) => Promise<{ tseSignatureCounter: string }>;
    transmitPeppol: (doc: GermanyEn16931Document, tseCounter: string) => Promise<{ peppolTransmissionId: string }>;
    cancelPeppolTransmission?: (peppolTransmissionId: string, reason: string) => Promise<void>;
    compensationStore?: CompensationPersistenceStore;
    tenantScope?: TenantScope;
  },
): CountryComplianceAdapter<GermanyEn16931Document, GermanyEn16931Result> {
  return {
    jurisdiction: 'DE',
    standardName: 'EN 16931 (XRechnung / ZUGFeRD + Peppol + Cloud TSE)',
    submitDocument: async (tenantId: string, doc: GermanyEn16931Document): Promise<GermanyEn16931Result> => {
      const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
      let transmittedId = '';
      let compensationRegistered = false;
      let res: DurableWorkflowResult<GermanyEn16931Result>;
      try {
        res = await runDurableWorkflowWithRetry<
        GermanyEn16931Document,
        GermanyEn16931Result
      >(
        engine,
        tenantId,
        'compliance.de.en16931',
        `de-en16931:${doc.invoiceNumber}:${doc.leitwegId}`,
        doc,
        async (ctx, input) => {
          const tse = await ctx.step('de_cloud_tse_sign', () => ops.signCloudTse(input));
          const peppol = await ctx.step('de_peppol_send', () => ops.transmitPeppol(input, tse.tseSignatureCounter));
          transmittedId = peppol.peppolTransmissionId;
          if (ops.cancelPeppolTransmission && transmittedId && !compensationRegistered) {
            compensationRegistered = true;
            const boundTxId = transmittedId;
            await saga.registerDurable(ctx.tenantId, input.invoiceNumber, 'de_peppol_send', async () => {
              await ops.cancelPeppolTransmission!(boundTxId, `rollback:${input.invoiceNumber}`);
            });
          }
          return {
            jurisdiction: 'DE',
            tenantId: ctx.tenantId,
            documentId: input.invoiceNumber,
            accepted: true,
            referenceCode: peppol.peppolTransmissionId,
            peppolTransmissionId: peppol.peppolTransmissionId,
            tseSignatureCounter: tse.tseSignatureCounter,
          };
        },
        { maxAttempts: 3 },
      );
      } catch (err) {
        if (ops.cancelPeppolTransmission && compensationRegistered) {
          const reason = err instanceof Error ? err.message : String(err);
          await saga.rollbackAll(tenantId, doc.invoiceNumber, `workflow-error:${reason}`);
        }
        throw err;
      }
      if (res.output) return res.output;
      if (ops.cancelPeppolTransmission && compensationRegistered) {
        await saga.rollbackAll(tenantId, doc.invoiceNumber, 'incomplete-workflow');
      }
      return {
        jurisdiction: 'DE',
        tenantId,
        documentId: doc.invoiceNumber,
        accepted: false,
        referenceCode: doc.invoiceNumber,
        peppolTransmissionId: transmittedId,
        tseSignatureCounter: '',
      };
    },
    compensateDocument: ops.cancelPeppolTransmission
      ? async (tenantId: string, doc: GermanyEn16931Document, reason: string): Promise<void> => {
          const txId = (doc.peppolTransmissionId ?? '').trim();
          const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
          await saga.registerDurable(tenantId, doc.invoiceNumber, 'de_cancel_peppol', async () => {
            if (!txId) {
              throw new Error(`Missing peppolTransmissionId for Germany EN16931 document ${doc.invoiceNumber}`);
            }
            await ops.cancelPeppolTransmission!(txId, reason);
          });
          await saga.rollbackAll(tenantId, doc.invoiceNumber, reason);
        }
      : undefined,
  };
}
