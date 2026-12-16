import {
  DurableWorkflowHandler,
  DurableWorkflowResult,
  DurableWorkflowStatus,
  NonRetryableWorkflowError,
  StartWorkflowOptions,
} from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';

export const DURABLE_WORKFLOWS_BRIDGE_ENV = 'DURABLE_WORKFLOWS_BRIDGE_ENABLED';

/**
 * Strictly off by default (`0` or unset). Only enabled when explicitly set to `'1'` or `'true'`.
 */
export function isDurableWorkflowsBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[DURABLE_WORKFLOWS_BRIDGE_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export async function runDurableWorkflowWithRetry<TInput extends Record<string, unknown>, TOutput>(
  engine: DurableWorkflowEngine,
  tenantId: string,
  workflowName: string,
  idempotencyKey: string,
  input: TInput,
  handler: DurableWorkflowHandler<TInput, TOutput>,
  options: StartWorkflowOptions = {},
): Promise<DurableWorkflowResult<TOutput>> {
  if (!engine.getRegisteredWorkflowNames().includes(workflowName)) {
    try {
      engine.registerWorkflow(workflowName, handler);
    } catch (err) {
      if (!engine.getRegisteredWorkflowNames().includes(workflowName)) {
        throw err;
      }
    }
  }
  const maxAttempts = options.maxAttempts ?? 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await engine.startOrResume<TInput, TOutput>(
        tenantId,
        workflowName,
        idempotencyKey,
        input,
        handler,
        { ...options, maxAttempts },
      );
      if (res.status === DurableWorkflowStatus.FAILED && attempt < maxAttempts) {
        continue;
      }
      return res;
    } catch (err) {
      if (err instanceof NonRetryableWorkflowError) {
        throw err;
      }
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('DEAD_LETTER') || attempt >= maxAttempts) {
        throw err;
      }
    }
  }
  throw lastError;
}
