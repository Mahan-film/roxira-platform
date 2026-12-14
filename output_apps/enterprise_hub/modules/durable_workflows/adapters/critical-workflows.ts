import {
  DurableStepContext,
  DurableWorkflowResult,
  StartWorkflowOptions,
} from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';

export const MOADIAN_WORKFLOW_NAME = 'tax.moadian.submit_invoice';
export const XRECHNUNG_WORKFLOW_NAME = 'tax.xrechnung.dispatch_invoice';
export const HEAVY_QUEUE_WORKFLOW_NAME = 'queue.heavy_batch.process';

export interface MoadianSubmissionInput extends Record<string, unknown> {
  invoiceId: string;
  taxId: string;
  /** Integer minor units serialized as decimal string to prevent float drift. */
  totalMinorUnits: string;
}

export interface MoadianSubmissionPorts {
  signPayload: (input: MoadianSubmissionInput) => Promise<{ signedPacket: string; uid: string }>;
  submitPacket: (packet: { signedPacket: string; uid: string }) => Promise<{ referenceNumber: string }>;
  pollReceipt: (referenceNumber: string) => Promise<{ status: 'SUCCESS' | 'PENDING'; taxCode: string }>;
}

export interface MoadianSubmissionOutput {
  invoiceId: string;
  referenceNumber: string;
  taxCode: string;
  receiptStatus: 'SUCCESS' | 'PENDING';
}

export function createMoadianSubmissionRunner(
  engine: DurableWorkflowEngine,
  ports: MoadianSubmissionPorts,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: MoadianSubmissionInput,
  ): Promise<MoadianSubmissionOutput> => {
    const signed = await ctx.step('prepare_and_sign_payload', () => ports.signPayload(input));
    const submitted = await ctx.step(
      'submit_to_moadian_api',
      () => ports.submitPacket(signed),
      { maxRetries: 2, retryDelayMs: 0 },
    );
    const receipt = await ctx.step(
      'poll_and_archive_receipt',
      () => ports.pollReceipt(submitted.referenceNumber),
      { maxRetries: 2, retryDelayMs: 0 },
    );
    return {
      invoiceId: input.invoiceId,
      referenceNumber: submitted.referenceNumber,
      taxCode: receipt.taxCode,
      receiptStatus: receipt.status,
    };
  };

  engine.registerWorkflow<MoadianSubmissionInput, MoadianSubmissionOutput>(
    MOADIAN_WORKFLOW_NAME,
    handler,
  );

  return (
    tenantId: string,
    input: MoadianSubmissionInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<MoadianSubmissionOutput>> =>
    engine.startOrResume(
      tenantId,
      MOADIAN_WORKFLOW_NAME,
      `moadian:${input.invoiceId}`,
      input,
      handler,
      options,
    );
}

export interface XRechnungDispatchInput extends Record<string, unknown> {
  invoiceId: string;
  leitwegId: string;
  totalMinorUnits: string;
}

export interface XRechnungDispatchPorts {
  renderUblXml: (input: XRechnungDispatchInput) => Promise<{ xmlHash: string; xml: string }>;
  validateSchematron: (xml: string) => Promise<{ valid: boolean; profile: string }>;
  dispatchPeppol: (payload: { leitwegId: string; xmlHash: string }) => Promise<{ transmissionId: string }>;
}

export interface XRechnungDispatchOutput {
  invoiceId: string;
  profile: string;
  transmissionId: string;
}

export function createXRechnungDispatchRunner(
  engine: DurableWorkflowEngine,
  ports: XRechnungDispatchPorts,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: XRechnungDispatchInput,
  ): Promise<XRechnungDispatchOutput> => {
    const rendered = await ctx.step('render_ubl_xml', () => ports.renderUblXml(input));
    const validation = await ctx.step('validate_schematron', async () => {
      const res = await ports.validateSchematron(rendered.xml);
      if (!res.valid) {
        throw new Error(`XRechnung Schematron validation failed for ${input.invoiceId}`);
      }
      return res;
    });
    const dispatched = await ctx.step(
      'dispatch_peppol',
      () => ports.dispatchPeppol({ leitwegId: input.leitwegId, xmlHash: rendered.xmlHash }),
      { maxRetries: 1, retryDelayMs: 0 },
    );
    return {
      invoiceId: input.invoiceId,
      profile: validation.profile,
      transmissionId: dispatched.transmissionId,
    };
  };

  engine.registerWorkflow<XRechnungDispatchInput, XRechnungDispatchOutput>(
    XRECHNUNG_WORKFLOW_NAME,
    handler,
  );

  return (
    tenantId: string,
    input: XRechnungDispatchInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<XRechnungDispatchOutput>> =>
    engine.startOrResume(
      tenantId,
      XRECHNUNG_WORKFLOW_NAME,
      `xrechnung:${input.invoiceId}`,
      input,
      handler,
      options,
    );
}

export interface HeavyQueueBatchInput extends Record<string, unknown> {
  batchId: string;
  items: string[];
  chunkSize: number;
}

export interface HeavyQueueBatchOutput {
  batchId: string;
  processedChunks: number;
  processedItems: number;
}

export function createHeavyQueueBatchRunner(
  engine: DurableWorkflowEngine,
  processChunk: (chunkIndex: number, items: string[]) => Promise<{ count: number }>,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: HeavyQueueBatchInput,
  ): Promise<HeavyQueueBatchOutput> => {
    const size = Math.max(1, input.chunkSize);
    let processedChunks = 0;
    let processedItems = 0;
    for (let offset = 0; offset < input.items.length; offset += size) {
      const chunkIndex = Math.floor(offset / size);
      const chunk = input.items.slice(offset, offset + size);
      const res = await ctx.step(`chunk_${chunkIndex}`, () => processChunk(chunkIndex, chunk));
      processedChunks += 1;
      processedItems += res.count;
    }
    return {
      batchId: input.batchId,
      processedChunks,
      processedItems,
    };
  };

  engine.registerWorkflow<HeavyQueueBatchInput, HeavyQueueBatchOutput>(
    HEAVY_QUEUE_WORKFLOW_NAME,
    handler,
  );

  return (
    tenantId: string,
    input: HeavyQueueBatchInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<HeavyQueueBatchOutput>> =>
    engine.startOrResume(
      tenantId,
      HEAVY_QUEUE_WORKFLOW_NAME,
      `batch:${input.batchId}`,
      input,
      handler,
      options,
    );
}
