import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import { DurableWorkflowEntity } from './entities/durable-workflow.entity';
import { DurableWorkflowStepEntity } from './entities/durable-workflow-step.entity';
import { DurableWorkflowsRepository } from './repositories/durable-workflows.repository';
import { DurableWorkflowEngine } from './services/durable-workflow.engine';

/**
 * Isolated PostgreSQL-backed Durable Workflow Engine (DBOS Transact pattern, MIT).
 * Keeps zero coupling to app.module.ts until promoted via a dedicated wiring PR.
 */
@Module({
  imports: [TypeOrmModule.forFeature([DurableWorkflowEntity, DurableWorkflowStepEntity])],
  providers: [TenantScope, DurableWorkflowsRepository, DurableWorkflowEngine],
  exports: [DurableWorkflowsRepository, DurableWorkflowEngine],
})
export class DurableWorkflowsModule {}
