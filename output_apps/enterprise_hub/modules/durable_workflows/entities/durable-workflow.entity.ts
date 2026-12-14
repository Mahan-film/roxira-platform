import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { DurableWorkflowStatus } from '../durable-workflow.types';

@Entity({ name: 'durable_workflows' })
@Unique('uq_durable_workflows_tenant_name_idem', ['tenantId', 'workflowName', 'idempotencyKey'])
@Index('idx_durable_workflows_recovery', ['tenantId', 'status', 'leaseExpiresAt'])
export class DurableWorkflowEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'workflow_name', type: 'text' })
  workflowName!: string;

  @Column({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string;

  @Column({ type: 'text', default: DurableWorkflowStatus.PENDING })
  status!: DurableWorkflowStatus;

  @Column({ name: 'input_json', type: 'jsonb', default: () => "'{}'::jsonb" })
  inputJson!: Record<string, unknown>;

  @Column({ name: 'output_json', type: 'jsonb', nullable: true })
  outputJson!: unknown | null;

  @Column({ name: 'error_message', type: 'text', nullable: true })
  errorMessage!: string | null;

  @Column({ name: 'attempt_count', type: 'int', default: 0 })
  attemptCount!: number;

  @Column({ name: 'max_attempts', type: 'int', default: 5 })
  maxAttempts!: number;

  @Column({ name: 'lease_owner', type: 'text', nullable: true })
  leaseOwner!: string | null;

  @Column({ name: 'lease_expires_at', type: 'timestamptz', nullable: true })
  leaseExpiresAt!: Date | null;

  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt!: Date | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
