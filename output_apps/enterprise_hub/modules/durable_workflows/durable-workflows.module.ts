import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import { DurableWorkflowsAdminController } from './controllers/durable-workflows-admin.controller';
import { DlqBatchReplayService } from './dlq-replay.service';
import { DurableWorkflowEventEntity } from './entities/durable-workflow-event.entity';
import { DurableWorkflowStepEntity } from './entities/durable-workflow-step.entity';
import { DurableWorkflowEntity } from './entities/durable-workflow.entity';
import { DurableWorkflowCompensationsRepository } from './repositories/durable-workflow-compensations.repository';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';
import { DurableWorkflowSchedulerService } from './services/durable-workflow-scheduler.service';

/**
 * PostgreSQL-backed Durable Workflow Engine (DBOS Transact pattern, MIT).
 * Includes durable sleep, durable recv/events, multi-tenant DLQ/replay,
 * TenantScope-backed Saga compensation persistence, and Admin API.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      DurableWorkflowEntity,
      DurableWorkflowStepEntity,
      DurableWorkflowEventEntity,
    ]),
  ],
  controllers: [DurableWorkflowsAdminController],
  providers: [
    TenantScope,
    DurableWorkflowsRepository,
    DurableWorkflowCompensationsRepository,
    DurableWorkflowEngine,
    DurableWorkflowSchedulerService,
    DlqBatchReplayService,
  ],
  exports: [
    DurableWorkflowsRepository,
    DurableWorkflowCompensationsRepository,
    DurableWorkflowEngine,
    DurableWorkflowSchedulerService,
    DlqBatchReplayService,
  ],
})
export class DurableWorkflowsModule {}
