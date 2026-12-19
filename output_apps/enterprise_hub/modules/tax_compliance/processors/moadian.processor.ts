import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  MOADIAN_POLL_JOB,
  MOADIAN_QUEUE,
  MOADIAN_SEND_JOB,
  MOADIAN_SYNC_STATUS_JOB,
  MOADIAN_TX_JOB,
} from '../constants/moadian.constants';
import { MoadianJobData, MoadianJobOutcome, MoadianService } from '../services/moadian.service';
import { TaxTransmissionService, TransmissionOutcome } from '../services/tax-transmission.service';
import { DurableWorkflowEngine } from '../../durable_workflows/services/durable-workflow.engine';
import { isDurableWorkflowsBridgeEnabled, executeMoadianJobDurably } from '../../durable_workflows/bridges';

@Processor(MOADIAN_QUEUE)
export class MoadianProcessor extends WorkerHost {
  private readonly logger = new Logger(MoadianProcessor.name);

  constructor(
    private readonly moadianService: MoadianService,
    private readonly transmission?: TaxTransmissionService,
    @Optional() private readonly durableEngine?: DurableWorkflowEngine,
  ) {
    super();
  }

  async process(
    job: Job<MoadianJobData>,
  ): Promise<{ outcome: MoadianJobOutcome | TransmissionOutcome | 'rejected' }> {
    const isFinalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);

    if (job.name === MOADIAN_SYNC_STATUS_JOB) {
      const syncTenantId = typeof job.data?.tenantId === 'string' ? job.data.tenantId.trim() : '';
      if (isDurableWorkflowsBridgeEnabled() && this.durableEngine && syncTenantId.length > 0) {
        const durRes = await executeMoadianJobDurably(
          {
            engine: this.durableEngine,
            onSyncStatus: (t) => this.moadianService.syncNonFinalSubmissions(t),
          },
          syncTenantId,
          {
            jobName: job.name,
            data: { ...(job.data ?? ({} as MoadianJobData)), tenantId: syncTenantId },
            isFinalAttempt,
            attemptsMade: job.attemptsMade,
          },
        );
        if (durRes.output) return { outcome: durRes.output.outcome };
      }
      await this.moadianService.syncNonFinalSubmissions(job.data?.tenantId);
      return { outcome: 'done' };
    }

    const tenantId = typeof job.data?.tenantId === 'string' ? job.data.tenantId.trim() : '';
    const submissionId = typeof job.data?.submissionId === 'string' ? job.data.submissionId.trim() : '';
    if (tenantId.length === 0 || submissionId.length === 0) {
      this.logger.error('Moadian job rejected: payload is missing tenantId/submissionId.');
      return { outcome: 'rejected' };
    }
    const cleanTenantId = tenantId;
    const cleanSubmissionId = submissionId;

    if (isDurableWorkflowsBridgeEnabled() && this.durableEngine) {
      const durRes = await executeMoadianJobDurably(
        {
          engine: this.durableEngine,
          onSend: (d, fin, att) => this.moadianService.processSend(d, fin, att),
          onTransmission: (d, fin) => {
            if (!this.transmission) throw new Error('TaxTransmissionService is not available in MoadianProcessor.');
            return this.transmission.process(d, fin);
          },
          onPoll: (d) => this.moadianService.processPoll(d),
        },
        cleanTenantId,
        {
          jobName: job.name,
          data: { tenantId: cleanTenantId, submissionId: cleanSubmissionId },
          isFinalAttempt,
          attemptsMade: job.attemptsMade,
        },
      );
      if (durRes.output) return { outcome: durRes.output.outcome };
    }

    switch (job.name) {
      case MOADIAN_SEND_JOB:
        return {
          outcome: await this.moadianService.processSend(
            { tenantId: cleanTenantId, submissionId: cleanSubmissionId },
            isFinalAttempt,
            job.attemptsMade,
          ),
        };
      case MOADIAN_TX_JOB:
        if (!this.transmission) {
          throw new Error('TaxTransmissionService is not available in MoadianProcessor.');
        }
        return {
          outcome: await this.transmission.process(
            { tenantId: cleanTenantId, submissionId: cleanSubmissionId },
            isFinalAttempt,
          ),
        };
      case MOADIAN_POLL_JOB:
        return { outcome: await this.moadianService.processPoll({ tenantId: cleanTenantId, submissionId: cleanSubmissionId }) };
      default:
        this.logger.warn(`Unknown moadian job received: ${job.name}`);
        return { outcome: 'rejected' };
    }
  }
}
