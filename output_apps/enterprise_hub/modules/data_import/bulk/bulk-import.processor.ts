import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import { BulkImportRunner } from './bulk-import.runner';
import { BulkImportService } from './bulk-import.service';
import { BulkPostService, BulkPostTable } from './bulk-post.service';
import { BULK_CLEANUP_JOB, BULK_SWEEP_JOB, BULK_POST_JOB, BULK_QUEUE_NAME, BULK_RUN_JOB } from './bulk.constants';
import { DurableWorkflowEngine } from '../../durable_workflows/services/durable-workflow.engine';
import { isDurableWorkflowsBridgeEnabled, executeBulkImportJobDurably } from '../../durable_workflows/bridges';

@Processor(BULK_QUEUE_NAME, { concurrency: 1, lockDuration: 120_000, stalledInterval: 60_000 })
export class BulkImportProcessor extends WorkerHost {
  private readonly logger = new Logger(BulkImportProcessor.name);

  constructor(
    private readonly runner: BulkImportRunner,
    private readonly post: BulkPostService,
    private readonly service: BulkImportService,
    @Optional() private readonly durableEngine?: DurableWorkflowEngine,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    if (job.name === BULK_SWEEP_JOB) return { swept: await this.service.sweep() };

    const rawData = (job.data ?? {}) as {
      tenantId?: unknown;
      jobId?: unknown;
      tables?: BulkPostTable[];
      batchId?: string;
    };
    const tenantId = typeof rawData.tenantId === 'string' ? rawData.tenantId.trim() : '';
    const jobId = typeof rawData.jobId === 'string' ? rawData.jobId.trim() : '';
    if (!tenantId || !jobId) {
      this.logger.error('Bulk job rejected: missing tenantId/jobId.');
      return { ok: false };
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);

    if (isDurableWorkflowsBridgeEnabled() && this.durableEngine) {
      const durRes = await executeBulkImportJobDurably(
        {
          engine: this.durableEngine,
          onRun: (t, j, o) => this.runner.run(t, j, o),
          onPost: (t, j, tbls, bId) => this.post.post(t, j, tbls, bId),
          onCleanup: (t, j) => this.service.cleanup(t, j),
        },
        tenantId,
        {
          jobName: job.name,
          jobId,
          finalAttempt,
          tables: rawData.tables,
          batchId: rawData.batchId,
        },
      );
      if (durRes.output) return durRes.output;
    }

    if (job.name === BULK_RUN_JOB) {
      return { outcome: await this.runner.run(tenantId, jobId, { finalAttempt }) };
    }
    if (job.name === BULK_POST_JOB) {
      const data = job.data as { tables: BulkPostTable[]; batchId: string };
      await this.post.post(tenantId, jobId, data.tables, data.batchId);
      return { ok: true };
    }
    if (job.name === BULK_CLEANUP_JOB) {
      await this.service.cleanup(tenantId, jobId);
      return { ok: true };
    }
    this.logger.warn(`Unknown bulk job: ${job.name}`);
    return { ok: false };
  }
}
