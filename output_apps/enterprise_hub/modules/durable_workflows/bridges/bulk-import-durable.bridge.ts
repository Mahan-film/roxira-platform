import type { BulkPostTable } from '../../data_import/bulk/bulk-post.service';
import { DurableWorkflowResult, NonRetryableWorkflowError } from '../durable-workflow.types';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';
import {
  DURABLE_WORKFLOWS_BRIDGE_ENV,
  isDurableWorkflowsBridgeEnabled,
  runDurableWorkflowWithRetry,
} from './bridge-flag.util';

export const BULK_IMPORT_PROCESSOR_BRIDGE_WORKFLOW = 'processor.bulk_import.durable_job';

export type BulkImportProcessorBridgeDeps = {
  engine: DurableWorkflowEngine;
  onRun?: (tenantId: string, jobId: string, opts: { finalAttempt: boolean }) => Promise<unknown>;
  onPost?: (tenantId: string, jobId: string, tables: BulkPostTable[], batchId: string) => Promise<unknown>;
  onCleanup?: (tenantId: string, jobId: string) => Promise<unknown>;
  maxAttempts?: number;
};

export type BulkImportDurablePayload = {
  jobName: string;
  jobId: string;
  finalAttempt: boolean;
  tables?: BulkPostTable[];
  batchId?: string;
  [key: string]: unknown;
};

export type BulkImportDurableOutput = {
  ok: boolean;
  outcome?: unknown;
};

export async function executeBulkImportJobDurably(
  deps: BulkImportProcessorBridgeDeps,
  tenantId: string,
  payload: BulkImportDurablePayload,
): Promise<DurableWorkflowResult<BulkImportDurableOutput>> {
  if (!isDurableWorkflowsBridgeEnabled()) {
    throw new NonRetryableWorkflowError(
      `${DURABLE_WORKFLOWS_BRIDGE_ENV} is disabled; refusing durable bulk import execution.`,
    );
  }
  const idemKey = `bulk:${payload.jobName}:${payload.jobId}:${payload.batchId ?? 'main'}`;
  return runDurableWorkflowWithRetry<BulkImportDurablePayload, BulkImportDurableOutput>(
    deps.engine,
    tenantId,
    BULK_IMPORT_PROCESSOR_BRIDGE_WORKFLOW,
    idemKey,
    payload,
    async (ctx, input) => {
      if (input.jobName === 'bulk-import-run') {
        const outcome = await ctx.step('bulk_run_step', async () => {
          if (!deps.onRun) throw new Error('Bulk run handler not configured');
          return deps.onRun(ctx.tenantId, input.jobId, { finalAttempt: input.finalAttempt });
        });
        return { ok: true, outcome };
      }
      if (input.jobName === 'bulk-import-post') {
        const outcome = await ctx.step('bulk_post_step', async () => {
          if (!deps.onPost) throw new Error('Bulk post handler not configured');
          return deps.onPost(ctx.tenantId, input.jobId, input.tables ?? [], input.batchId ?? '');
        });
        return { ok: true, outcome };
      }
      if (input.jobName === 'bulk-import-cleanup') {
        const outcome = await ctx.step('bulk_cleanup_step', async () => {
          if (!deps.onCleanup) throw new Error('Bulk cleanup handler not configured');
          return deps.onCleanup(ctx.tenantId, input.jobId);
        });
        return { ok: true, outcome };
      }
      return { ok: false };
    },
    { maxAttempts: deps.maxAttempts ?? 3 },
  );
}
