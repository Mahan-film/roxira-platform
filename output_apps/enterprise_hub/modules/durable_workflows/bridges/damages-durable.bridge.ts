import type { CreateDamageCalculationDto } from '../../damages/dto/create-damage-calculation.dto';
import { DurableWorkflowResult, NonRetryableWorkflowError } from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';
import {
  DURABLE_WORKFLOWS_BRIDGE_ENV,
  isDurableWorkflowsBridgeEnabled,
  runDurableWorkflowWithRetry,
} from './bridge-flag.util';

export const DAMAGES_PROCESSOR_BRIDGE_WORKFLOW = 'processor.damages.durable_batch';

export type DamagesProcessorBridgeDeps = {
  engine: DurableWorkflowEngine;
  calculateOne: (tenantId: string, item: CreateDamageCalculationDto) => Promise<unknown>;
  maxAttempts?: number;
};

export type DamagesDurableBatchPayload = {
  batchKey: string;
  items: CreateDamageCalculationDto[];
  [key: string]: unknown;
};

export type DamagesDurableBatchOutput = {
  processed: number;
  failed: number;
};

export async function executeDamagesBatchDurably(
  deps: DamagesProcessorBridgeDeps,
  tenantId: string,
  payload: DamagesDurableBatchPayload,
): Promise<DurableWorkflowResult<DamagesDurableBatchOutput>> {
  if (!isDurableWorkflowsBridgeEnabled()) {
    throw new NonRetryableWorkflowError(
      `${DURABLE_WORKFLOWS_BRIDGE_ENV} is disabled; refusing durable damages batch execution.`,
    );
  }
  return runDurableWorkflowWithRetry<DamagesDurableBatchPayload, DamagesDurableBatchOutput>(
    deps.engine,
    tenantId,
    DAMAGES_PROCESSOR_BRIDGE_WORKFLOW,
    `damages:${payload.batchKey}`,
    payload,
    async (ctx, input) => {
      let processed = 0;
      let failed = 0;
      for (let idx = 0; idx < input.items.length; idx += 1) {
        const item = input.items[idx];
        const stepName = `damage_item_${String((item as unknown as Record<string, unknown>)?.contractReferenceNumber ?? (item as unknown as Record<string, unknown>)?.id ?? JSON.stringify(item)).trim()}`;
        const ok = await ctx.step(stepName, async () => {
          try {
            await deps.calculateOne(ctx.tenantId, item);
            return true;
          } catch {
            return false;
          }
        });
        if (ok) processed += 1;
        else failed += 1;
      }
      return { processed, failed };
    },
    { maxAttempts: deps.maxAttempts ?? 3 },
  );
}
