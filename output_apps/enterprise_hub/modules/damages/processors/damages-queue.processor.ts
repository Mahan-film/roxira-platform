import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import { CreateDamageCalculationDto } from '../dto/create-damage-calculation.dto';
import { DamagesService } from '../services/damages.service';
import { DAMAGES_BULK_JOB_NAME, DAMAGES_QUEUE_NAME } from '../constants/damages.constants';
import { DurableWorkflowEngine } from '../../durable_workflows/services/durable-workflow.engine';
import { isDurableWorkflowsBridgeEnabled, executeDamagesBatchDurably } from '../../durable_workflows/bridges';

interface BulkDamageJobPayload {
  tenantId: string;
  items: CreateDamageCalculationDto[];
}

@Processor(DAMAGES_QUEUE_NAME)
export class DamagesQueueProcessor extends WorkerHost {
  private readonly logger = new Logger(DamagesQueueProcessor.name);

  constructor(
    private readonly damagesService: DamagesService,
    @Optional() private readonly durableEngine?: DurableWorkflowEngine,
  ) {
    super();
  }

  async process(job: Job<BulkDamageJobPayload>): Promise<{ processed: number; failed: number }> {
    if (job.name !== DAMAGES_BULK_JOB_NAME) {
      this.logger.warn(`Unknown job name received: ${job.name}`);
      return { processed: 0, failed: 0 };
    }

    const { tenantId, items } = job.data ?? ({} as BulkDamageJobPayload);

    if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
      this.logger.error(
        'Bulk damages job rejected: payload is missing a valid tenantId.',
      );
      return { processed: 0, failed: 0 };
    }
    const cleanTenantId = tenantId.trim();

    if (!Array.isArray(items) || items.length === 0) {
      return { processed: 0, failed: 0 };
    }

    if (isDurableWorkflowsBridgeEnabled() && this.durableEngine) {
      const durRes = await executeDamagesBatchDurably(
        {
          engine: this.durableEngine,
          calculateOne: (t, it) => this.damagesService.calculateAndPersist(t, it),
        },
        cleanTenantId,
        { batchKey: String(job.id ?? `${cleanTenantId}:${items.length}`), items },
      );
      if (durRes.output) return durRes.output;
    }

    let processed = 0;
    let failed = 0;

    for (const item of items) {
      try {
        await this.damagesService.calculateAndPersist(cleanTenantId, item);
        processed += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(
          `خطا در محاسبه خسارت برای مرجع ${item.contractReferenceNumber ?? 'نامشخص'}: ${
            (error as Error).message
          }`,
        );
      }

      await job.updateProgress(Math.round(((processed + failed) / items.length) * 100));
    }

    return { processed, failed };
  }
}
