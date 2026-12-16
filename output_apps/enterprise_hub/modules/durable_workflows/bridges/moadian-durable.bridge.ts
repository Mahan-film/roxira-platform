import type { MoadianJobData, MoadianJobOutcome } from '../../tax_compliance/services/moadian.service';
import type { TransmissionOutcome } from '../../tax_compliance/services/tax-transmission.service';
import { DurableWorkflowResult, NonRetryableWorkflowError } from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';
import { runDurableWorkflowWithRetry } from './bridge-flag.util';

export const MOADIAN_PROCESSOR_BRIDGE_WORKFLOW = 'processor.moadian.durable_job';

export type MoadianBridgeOutcome = MoadianJobOutcome | TransmissionOutcome | 'done' | 'rejected';

export type MoadianProcessorBridgeDeps = {
  engine: DurableWorkflowEngine;
  onSyncStatus?: (tenantId?: string) => Promise<unknown>;
  onSend?: (data: MoadianJobData, isFinalAttempt: boolean, attemptsMade: number) => Promise<MoadianJobOutcome>;
  onTransmission?: (data: MoadianJobData, isFinalAttempt: boolean) => Promise<TransmissionOutcome>;
  onPoll?: (data: MoadianJobData) => Promise<MoadianJobOutcome>;
  maxAttempts?: number;
};

export type MoadianProcessorDurablePayload = {
  jobName: string;
  data: MoadianJobData;
  isFinalAttempt: boolean;
  attemptsMade: number;
  [key: string]: unknown;
};

export type MoadianProcessorDurableOutput = {
  outcome: MoadianBridgeOutcome;
};

export async function executeMoadianJobDurably(
  deps: MoadianProcessorBridgeDeps,
  tenantId: string,
  payload: MoadianProcessorDurablePayload,
): Promise<DurableWorkflowResult<MoadianProcessorDurableOutput>> {
  const idemKey = `moadian:${payload.jobName}:${payload.data.submissionId ?? 'sync'}`;
  return runDurableWorkflowWithRetry<MoadianProcessorDurablePayload, MoadianProcessorDurableOutput>(
    deps.engine,
    tenantId,
    MOADIAN_PROCESSOR_BRIDGE_WORKFLOW,
    idemKey,
    payload,
    async (ctx, input) => {
      const outcome: MoadianBridgeOutcome = await ctx.step(`moadian_exec_${input.jobName}`, async () => {
        if (input.jobName === 'sync-moadian-status') {
          if (deps.onSyncStatus) await deps.onSyncStatus(input.data.tenantId);
          return 'done';
        }
        if (input.jobName === 'send-moadian-invoice') {
          if (!deps.onSend) throw new Error('Moadian send handler not configured');
          return deps.onSend(input.data, input.isFinalAttempt, input.attemptsMade);
        }
        if (input.jobName === 'transmit-tax-submission') {
          if (!deps.onTransmission) throw new Error('Tax transmission handler not configured');
          return deps.onTransmission(input.data, input.isFinalAttempt);
        }
        if (input.jobName === 'poll-moadian-status') {
          if (!deps.onPoll) throw new Error('Moadian poll handler not configured');
          return deps.onPoll(input.data);
        }
        throw new NonRetryableWorkflowError(`Unknown Moadian job name: ${input.jobName}`);
      });
      return { outcome };
    },
    { maxAttempts: deps.maxAttempts ?? 3 },
  );
}
