import { minorToDecimal, toMinor } from '../../accounting/money';
import type { MoadianJobData, MoadianJobOutcome } from '../../tax_compliance/services/moadian.service';
import type {
  TransmissionJobData,
  TransmissionOutcome,
} from '../../tax_compliance/services/tax-transmission.service';
import {
  DurableStepContext,
  DurableWorkflowResult,
  NonRetryableWorkflowError,
  StartWorkflowOptions,
} from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';

export const MOADIAN_BRIDGE_WORKFLOW = 'bridge.moadian.durable_transmission';
export const XRECHNUNG_BRIDGE_WORKFLOW = 'bridge.xrechnung.durable_dispatch';
export const HEAVY_QUEUE_BRIDGE_WORKFLOW = 'bridge.bullmq.durable_heavy_job';

/** Structural port matching `MoadianService` + `TaxTransmissionService` without circular NestJS imports. */
export interface MoadianEnterprisePort {
  processSend: (
    data: MoadianJobData,
    isFinalAttempt: boolean,
    attemptsMade: number,
  ) => Promise<MoadianJobOutcome>;
  processPoll: (data: MoadianJobData) => Promise<MoadianJobOutcome>;
  processTransmission?: (
    data: TransmissionJobData,
    isFinalAttempt: boolean,
  ) => Promise<TransmissionOutcome>;
}

export interface MoadianBridgeInput extends Record<string, unknown> {
  submissionId: string;
  useOutboxTransmission?: boolean;
  pollDelayMs?: number;
  maxPolls?: number;
  /** Exact decimal string or safe integer; validated into bigint minor units before transmission. */
  grossDecimalAmount: string;
}

export interface MoadianBridgeOutput {
  submissionId: string;
  grossDecimalNormalized: string;
  sendOutcome: MoadianJobOutcome | TransmissionOutcome;
  finalOutcome: MoadianJobOutcome | TransmissionOutcome;
  pollsPerformed: number;
}

/**
 * Wraps the live `MoadianService` / `TaxTransmissionService` pipeline in PostgreSQL durable
 * checkpoints + `ctx.sleep()` poll delays so a pod restart or BullMQ crash never duplicates
 * `processSend` or loses pending inquiry polling.
 */
export function createMoadianEnterpriseBridge(
  engine: DurableWorkflowEngine,
  port: MoadianEnterprisePort,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: MoadianBridgeInput,
  ): Promise<MoadianBridgeOutput> => {
    const validatedMinor = toMinor(input.grossDecimalAmount);
    if (validatedMinor < 0n) {
      throw new NonRetryableWorkflowError('Moadian submission amount cannot be negative');
    }
    const grossDecimalNormalized = minorToDecimal(validatedMinor);
    const pollDelayMs = Math.max(0, input.pollDelayMs ?? 15_000);
    const maxPolls = Math.max(1, Math.min(20, input.maxPolls ?? 5));

    const sendOutcome = await ctx.step('moadian_send_packet', async () => {
      if (input.useOutboxTransmission && port.processTransmission) {
        return port.processTransmission(
          { tenantId: ctx.tenantId, submissionId: input.submissionId },
          false,
        );
      }
      return port.processSend(
        { tenantId: ctx.tenantId, submissionId: input.submissionId },
        false,
        Math.max(0, ctx.attemptCount - 1),
      );
    });

    if (sendOutcome === 'done') {
      return {
        submissionId: input.submissionId,
        grossDecimalNormalized,
        sendOutcome,
        finalOutcome: 'done',
        pollsPerformed: 0,
      };
    }

    let finalOutcome: MoadianJobOutcome | TransmissionOutcome = sendOutcome;
    let pollsPerformed = 0;

    for (let pollIndex = 1; pollIndex <= maxPolls; pollIndex += 1) {
      await ctx.sleep(`moadian_poll_wait_${pollIndex}`, pollDelayMs);
      finalOutcome = await ctx.step(`moadian_poll_attempt_${pollIndex}`, () =>
        port.processPoll({ tenantId: ctx.tenantId, submissionId: input.submissionId }),
      );
      pollsPerformed = pollIndex;
      if (finalOutcome === 'done') {
        break;
      }
    }

    if (finalOutcome !== 'done') {
      throw new Error(
        `Moadian submission ${input.submissionId} still pending after ${pollsPerformed} durable poll(s)`,
      );
    }

    return {
      submissionId: input.submissionId,
      grossDecimalNormalized,
      sendOutcome,
      finalOutcome,
      pollsPerformed,
    };
  };

  engine.registerWorkflow<MoadianBridgeInput, MoadianBridgeOutput>(
    MOADIAN_BRIDGE_WORKFLOW,
    handler,
  );

  return (
    tenantId: string,
    input: MoadianBridgeInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<MoadianBridgeOutput>> =>
    engine.startOrResume(
      tenantId,
      MOADIAN_BRIDGE_WORKFLOW,
      `moadian-bridge:${input.submissionId}`,
      input,
      handler,
      options,
    );
}

export interface XRechnungBridgeInput extends Record<string, unknown> {
  invoiceId: string;
  leitwegId: string;
  currencyCode: string;
  lineNetAmounts: string[];
  lineVatAmounts: string[];
  cooldownBeforeDispatchMs?: number;
}

export interface XRechnungEnterprisePort {
  buildUblDocument: (args: {
    tenantId: string;
    invoiceId: string;
    leitwegId: string;
    currencyCode: string;
    netTotalDecimal: string;
    vatTotalDecimal: string;
    grossTotalDecimal: string;
  }) => Promise<{ xmlHash: string; xml: string }>;
  validateProfile: (xml: string) => Promise<{ valid: boolean; errors?: string[]; profile: string }>;
  transmitPeppol: (args: {
    tenantId: string;
    invoiceId: string;
    leitwegId: string;
    xmlHash: string;
  }) => Promise<{ transmissionId: string }>;
}

export interface XRechnungBridgeOutput {
  invoiceId: string;
  profile: string;
  transmissionId: string;
  netTotalDecimal: string;
  vatTotalDecimal: string;
  grossTotalDecimal: string;
}

/**
 * Durable XRechnung 3.0 / Peppol bridge using exact `bigint` minor-unit sums from
 * `modules/accounting/money.ts` (zero floating-point math) + optional durable sleep cooldown.
 */
export function createXRechnungEnterpriseBridge(
  engine: DurableWorkflowEngine,
  port: XRechnungEnterprisePort,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: XRechnungBridgeInput,
  ): Promise<XRechnungBridgeOutput> => {
    const netMinor = input.lineNetAmounts.reduce<bigint>((acc, v) => acc + toMinor(v), 0n);
    const vatMinor = input.lineVatAmounts.reduce<bigint>((acc, v) => acc + toMinor(v), 0n);
    const grossMinor = netMinor + vatMinor;
    if (grossMinor <= 0n) {
      throw new NonRetryableWorkflowError('XRechnung gross total must be strictly positive');
    }
    const netTotalDecimal = minorToDecimal(netMinor);
    const vatTotalDecimal = minorToDecimal(vatMinor);
    const grossTotalDecimal = minorToDecimal(grossMinor);

    const rendered = await ctx.step('xrechnung_build_ubl', () =>
      port.buildUblDocument({
        tenantId: ctx.tenantId,
        invoiceId: input.invoiceId,
        leitwegId: input.leitwegId,
        currencyCode: input.currencyCode,
        netTotalDecimal,
        vatTotalDecimal,
        grossTotalDecimal,
      }),
    );

    const validation = await ctx.step('xrechnung_validate_schematron', async () => {
      const res = await port.validateProfile(rendered.xml);
      if (!res.valid) {
        throw new NonRetryableWorkflowError(
          `XRechnung Schematron rejected ${input.invoiceId}: ${(res.errors ?? []).join('; ')}`,
        );
      }
      return res;
    });

    if ((input.cooldownBeforeDispatchMs ?? 0) > 0) {
      await ctx.sleep('xrechnung_dispatch_cooldown', input.cooldownBeforeDispatchMs ?? 0);
    }

    const transmitted = await ctx.step(
      'xrechnung_transmit_peppol',
      () =>
        port.transmitPeppol({
          tenantId: ctx.tenantId,
          invoiceId: input.invoiceId,
          leitwegId: input.leitwegId,
          xmlHash: rendered.xmlHash,
        }),
      { maxRetries: 1, retryDelayMs: 0 },
    );

    return {
      invoiceId: input.invoiceId,
      profile: validation.profile,
      transmissionId: transmitted.transmissionId,
      netTotalDecimal,
      vatTotalDecimal,
      grossTotalDecimal,
    };
  };

  engine.registerWorkflow<XRechnungBridgeInput, XRechnungBridgeOutput>(
    XRECHNUNG_BRIDGE_WORKFLOW,
    handler,
  );

  return (
    tenantId: string,
    input: XRechnungBridgeInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<XRechnungBridgeOutput>> =>
    engine.startOrResume(
      tenantId,
      XRECHNUNG_BRIDGE_WORKFLOW,
      `xrechnung-bridge:${input.invoiceId}`,
      input,
      handler,
      options,
    );
}

export interface HeavyQueueJobInput extends Record<string, unknown> {
  queueName: string;
  jobKey: string;
  recordIds: string[];
  chunkSize: number;
  paceDelayMs?: number;
}

export interface HeavyQueueJobOutput {
  queueName: string;
  jobKey: string;
  chunksCompleted: number;
  recordsProcessed: number;
}

/**
 * Wraps heavy BullMQ worker workloads (`bulk-import`, `package-import`, `damages-queue`,
 * `recurring-vouchers`) with durable per-chunk checkpoints and optional durable sleep pacing.
 */
export function createHeavyQueueDurableBridge(
  engine: DurableWorkflowEngine,
  runChunk: (args: {
    tenantId: string;
    queueName: string;
    chunkIndex: number;
    recordIds: string[];
  }) => Promise<{ processed: number }>,
) {
  const handler = async (
    ctx: DurableStepContext,
    input: HeavyQueueJobInput,
  ): Promise<HeavyQueueJobOutput> => {
    const size = Math.max(1, input.chunkSize);
    const paceDelayMs = Math.max(0, input.paceDelayMs ?? 0);
    let chunksCompleted = 0;
    let recordsProcessed = 0;

    for (let offset = 0; offset < input.recordIds.length; offset += size) {
      const chunkIndex = Math.floor(offset / size);
      const slice = input.recordIds.slice(offset, offset + size);
      const res = await ctx.step(`heavy_chunk_${chunkIndex}`, () =>
        runChunk({
          tenantId: ctx.tenantId,
          queueName: input.queueName,
          chunkIndex,
          recordIds: slice,
        }),
      );
      chunksCompleted += 1;
      recordsProcessed += res.processed;

      const hasMore = offset + size < input.recordIds.length;
      if (hasMore && paceDelayMs > 0) {
        await ctx.sleep(`heavy_pace_after_${chunkIndex}`, paceDelayMs);
      }
    }

    return {
      queueName: input.queueName,
      jobKey: input.jobKey,
      chunksCompleted,
      recordsProcessed,
    };
  };

  engine.registerWorkflow<HeavyQueueJobInput, HeavyQueueJobOutput>(
    HEAVY_QUEUE_BRIDGE_WORKFLOW,
    handler,
  );

  return (
    tenantId: string,
    input: HeavyQueueJobInput,
    options?: StartWorkflowOptions,
  ): Promise<DurableWorkflowResult<HeavyQueueJobOutput>> =>
    engine.startOrResume(
      tenantId,
      HEAVY_QUEUE_BRIDGE_WORKFLOW,
      `heavy-queue:${input.queueName}:${input.jobKey}`,
      input,
      handler,
      options,
    );
}
