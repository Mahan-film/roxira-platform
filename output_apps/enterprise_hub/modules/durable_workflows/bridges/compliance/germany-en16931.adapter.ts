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
  },
): CountryComplianceAdapter<GermanyEn16931Document, GermanyEn16931Result> {
  return {
    jurisdiction: 'DE',
    standardName: 'EN 16931 (XRechnung / ZUGFeRD + Peppol + Cloud TSE)',
    submitDocument: async (tenantId: string, doc: GermanyEn16931Document): Promise<GermanyEn16931Result> => {
      const saga = new SagaCompensationEngine(ops.compensationStore);
      let transmittedId = '';
      if (ops.cancelPeppolTransmission) {
        saga.register('de_peppol_send', async () => {
          if (transmittedId) await ops.cancelPeppolTransmission!(transmittedId, `rollback:${doc.invoiceNumber}`);
        });
      }
      const res: DurableWorkflowResult<GermanyEn16931Result> = await runDurableWorkflowWithRetry<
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
          const peppol = await ctx.step('de_peppol_send', async () => {
            const out = await ops.transmitPeppol(input, tse.tseSignatureCounter);
            transmittedId = out.peppolTransmissionId;
            return out;
          });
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
      if (res.output) return res.output;
      if (ops.cancelPeppolTransmission) await saga.rollbackAll(tenantId, doc.invoiceNumber, 'incomplete-workflow');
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
          const txId = (doc.peppolTransmissionId ?? doc.invoiceNumber).trim();
          const saga = new SagaCompensationEngine(ops.compensationStore);
          saga.register('de_cancel_peppol', () => ops.cancelPeppolTransmission!(txId, reason));
          await saga.rollbackAll(tenantId, doc.invoiceNumber, reason);
        }
      : undefined,
  };
}
