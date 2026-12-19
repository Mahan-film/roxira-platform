import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  DurableQueueMetrics,
  DurableWorkflowRecord,
  DurableWorkflowResult,
  DurableWorkflowStepRecord,
  EmitEventResult,
} from '../durable-workflow.types';
import {
  CancelWorkflowDto,
  EmitWorkflowEventDto,
  ListDeadLettersQueryDto,
  ReplayDeadLetterDto,
} from '../dto/durable-workflows-admin.dto';
import { DurableWorkflowEngine } from '../services/durable-workflow.engine';

export interface VerifiedAdminWorkflowRequest {
  access?: { tenantId?: string };
  user?: { tenantId?: string };
}

function requireVerifiedTenantId(req: VerifiedAdminWorkflowRequest): string {
  const tenantId = req?.access?.tenantId ?? req?.user?.tenantId;
  if (!tenantId || typeof tenantId !== 'string') {
    throw new ForbiddenException('Verified tenant context is required');
  }
  return tenantId;
}

/**
 * Multi-tenant operator API for Durable Workflows (DLQ inspection, step checkpoints,
 * dead-letter replay, cancellation, and external event delivery).
 * Protected by global JwtAuthGuard + RolesGuard + AccessGuard (`@Roles(UserRole.ADMIN)`).
 */
@ApiTags('Durable Workflows Admin')
@Roles(UserRole.ADMIN)
@Controller('enterprise-hub/ops/durable-workflows')
export class DurableWorkflowsAdminController {
  constructor(private readonly engine: DurableWorkflowEngine) {}


  @Get('metrics')
  @ApiOperation({ summary: 'Read tenant-scoped operational queue metrics (counts, oldest queued, DLQ & event rates)' })
  getQueueMetrics(@Req() req: VerifiedAdminWorkflowRequest): Promise<DurableQueueMetrics> {
    const tenantId = requireVerifiedTenantId(req);
    return this.engine.getQueueMetrics(tenantId);
  }

  @Get('dlq')
  @ApiOperation({ summary: 'List DEAD_LETTER durable workflows for the verified tenant' })
  listDeadLetters(
    @Req() req: VerifiedAdminWorkflowRequest,
    @Query() query: ListDeadLettersQueryDto,
  ): Promise<DurableWorkflowRecord[]> {
    const tenantId = requireVerifiedTenantId(req);
    return this.engine.listDeadLetters(tenantId, {
      workflowName: query.workflowName,
      limit: query.limit,
    });
  }

  @Get(':workflowId/steps')
  @ApiOperation({ summary: 'Inspect a durable workflow and its recorded step checkpoints' })
  async getWorkflowSteps(
    @Req() req: VerifiedAdminWorkflowRequest,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
  ): Promise<{ workflow: DurableWorkflowRecord; steps: DurableWorkflowStepRecord[] }> {
    const tenantId = requireVerifiedTenantId(req);
    const workflow = await this.engine.getWorkflow(tenantId, workflowId);
    if (!workflow) {
      throw new NotFoundException(`Durable workflow ${workflowId} not found`);
    }
    const steps = await this.engine.listWorkflowSteps(tenantId, workflowId);
    return { workflow, steps };
  }

  @Post(':workflowId/replay')
  @ApiOperation({ summary: 'Replay a DEAD_LETTER durable workflow inside the verified tenant' })
  async replayDeadLetter(
    @Req() req: VerifiedAdminWorkflowRequest,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Body() dto: ReplayDeadLetterDto,
  ): Promise<DurableWorkflowResult> {
    const tenantId = requireVerifiedTenantId(req);
    try {
      return await this.engine.replayDeadLetter(tenantId, workflowId, {
        additionalAttempts: dto.additionalAttempts,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('not found')) {
        throw new NotFoundException(msg);
      }
      throw err;
    }
  }

  @Post(':workflowId/cancel')
  @ApiOperation({ summary: 'Cancel a non-terminal durable workflow inside the verified tenant' })
  async cancelWorkflow(
    @Req() req: VerifiedAdminWorkflowRequest,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Body() dto: CancelWorkflowDto,
  ): Promise<DurableWorkflowRecord> {
    const tenantId = requireVerifiedTenantId(req);
    const cancelled = await this.engine.cancelWorkflow(tenantId, workflowId, dto.reason);
    if (!cancelled) {
      throw new NotFoundException(`Active durable workflow ${workflowId} not found`);
    }
    return cancelled;
  }

  @Post(':workflowId/events')
  @ApiOperation({ summary: 'Deliver an external event/webhook payload to a waiting workflow' })
  async emitEvent(
    @Req() req: VerifiedAdminWorkflowRequest,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Body() dto: EmitWorkflowEventDto,
  ): Promise<EmitEventResult> {
    const tenantId = requireVerifiedTenantId(req);
    try {
      return await this.engine.emitWorkflowEvent(tenantId, workflowId, dto.eventKey, dto.payload, {
        autoResume: dto.autoResume,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('not found')) {
        throw new NotFoundException(msg);
      }
      throw err;
    }
  }
}
