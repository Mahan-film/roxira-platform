import { TenantScope } from '../../../access/services/tenant-scope';
import { CompensationPersistenceStore, SagaCompensationEngine } from '../../compensation.engine';
import { DurableWorkflowResult } from '../../durable-workflow.types';
import { DurableWorkflowEngine } from '../../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from '../bridge-flag.util';
import { ComplianceSubmissionResult, CountryComplianceAdapter } from './compliance-adapter.contract';
import { resolveCompensationWorkflowUuid } from './workflow-uuid.util';

export type GermanyEn16931Document = {
  invoiceNumber: string;
  leitwegId: string;
  format: 'XRechnung' | 'ZUGFeRD';
  grossEurDecimal: string;
  peppolTransmissionId?: string;
  /** Optional durable workflow UUID when invoking compensateDocument for an existing execution. */
  workflowId?: string;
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
    /** Durable TenantScope-backed store (pass DurableWorkflowCompensationsRepository in production). */
    compensationStore?: CompensationPersistenceStore;
    /** Explicit TenantScope for RLS-enforced compensation persistence. */
    tenantScope?: TenantScope;
  },
): CountryComplianceAdapter<GermanyEn16931Document, GermanyEn16931Result> {
  return {
    jurisdiction: 'DE',
    standardName: 'EN 16931 (XRechnung / ZUGFeRD + Peppol + Cloud TSE)',
    submitDocument: async (tenantId: string, doc: GermanyEn16931Document): Promise<GermanyEn16931Result> => {
      const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
      let activeWorkflowId = '';
      let lastTransmittedId = '';
      let res: DurableWorkflowResult<GermanyEn16931Result>;
      try {
        res = await runDurableWorkflowWithRetry<GermanyEn16931Document, GermanyEn16931Result>(
          engine,
          tenantId,
          'compliance.de.en16931',
          `de-en16931:${doc.invoiceNumber}:${doc.leitwegId}`,
          doc,
          async (ctx, input) => {
            const workflowUuid = resolveCompensationWorkflowUuid(
              ctx.workflowId,
              `${ctx.tenantId}:de-en16931:${input.invoiceNumber}:${input.leitwegId}`,
            );
            activeWorkflowId = workflowUuid;
            const tse = await ctx.step('de_cloud_tse_sign', () => ops.signCloudTse(input));
            const peppol = await ctx.step('de_peppol_send', () =>
              ops.transmitPeppol(input, tse.tseSignatureCounter),
            );
            const boundTxId = peppol.peppolTransmissionId;
            const boundInvoiceNo = input.invoiceNumber;
            lastTransmittedId = boundTxId;
            if (ops.cancelPeppolTransmission && boundTxId) {
              // Keyed by durable workflow UUID (matches durable_workflow_compensations.workflow_id uuid column)
              await saga.registerDurable(ctx.tenantId, workflowUuid, 'de_peppol_send', async () => {
                await ops.cancelPeppolTransmission!(boundTxId, `rollback:${boundInvoiceNo}`);
              });
            }
            return {
              jurisdiction: 'DE',
              tenantId: ctx.tenantId,
              documentId: boundInvoiceNo,
              accepted: true,
              referenceCode: boundTxId,
              peppolTransmissionId: boundTxId,
              tseSignatureCounter: tse.tseSignatureCounter,
            };
          },
          { maxAttempts: 3 },
        );
      } catch (err) {
        if (ops.cancelPeppolTransmission && saga.listRegistered().length > 0) {
          const reason = err instanceof Error ? err.message : String(err);
          const wfUuid = resolveCompensationWorkflowUuid(
            activeWorkflowId || doc.workflowId,
            `${tenantId}:de-en16931:${doc.invoiceNumber}:${doc.leitwegId}`,
          );
          await saga.rollbackAll(tenantId, wfUuid, `workflow-error:${reason}`);
        }
        throw err;
      }
      if (res.output) return res.output;
      if (ops.cancelPeppolTransmission && saga.listRegistered().length > 0) {
        const wfUuid = resolveCompensationWorkflowUuid(
          activeWorkflowId || res.workflowId || doc.workflowId,
          `${tenantId}:de-en16931:${doc.invoiceNumber}:${doc.leitwegId}`,
        );
        await saga.rollbackAll(tenantId, wfUuid, 'incomplete-workflow');
      }
      return {
        jurisdiction: 'DE',
        tenantId,
        documentId: doc.invoiceNumber,
        accepted: false,
        referenceCode: doc.invoiceNumber,
        peppolTransmissionId: lastTransmittedId,
        tseSignatureCounter: '',
      };
    },
    compensateDocument: ops.cancelPeppolTransmission
      ? async (tenantId: string, doc: GermanyEn16931Document, reason: string): Promise<void> => {
          const txId = (doc.peppolTransmissionId ?? '').trim();
          const invoiceNumber = doc.invoiceNumber;
          const wfUuid = resolveCompensationWorkflowUuid(
            doc.workflowId,
            `${tenantId}:de-en16931:${doc.invoiceNumber}:${doc.leitwegId}`,
          );
          const saga = new SagaCompensationEngine(ops.compensationStore, ops.tenantScope);
          await saga.registerDurable(tenantId, wfUuid, 'de_cancel_peppol', async () => {
            if (!txId) {
              throw new Error(`Missing peppolTransmissionId for Germany EN16931 document ${invoiceNumber}`);
            }
            await ops.cancelPeppolTransmission!(txId, reason);
          });
          await saga.rollbackAll(tenantId, wfUuid, reason);
        }
      : undefined,
  };
}
