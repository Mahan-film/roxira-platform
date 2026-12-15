import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 3 Durable Workflows schema migration: ensures `durable_workflows` and
 * `durable_workflow_steps` exist with FORCE RLS, adds durable sleep (`wakeup_at`) and
 * Dead-Letter Queue (`DEAD_LETTER`, `dead_lettered_at`, `dead_letter_reason`) support.
 * Idempotent whether applied standalone on main or after PR #1794.
 */
export class DurableWorkflowsSleepAndDlq1789900112000 implements MigrationInterface {
  name = 'DurableWorkflowsSleepAndDlq1789900112000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "durable_workflows" (
        "id" uuid PRIMARY KEY,
        "tenant_id" uuid NOT NULL,
        "workflow_name" text NOT NULL,
        "idempotency_key" text NOT NULL,
        "status" text NOT NULL,
        "input_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "output_json" jsonb NULL,
        "error_message" text NULL,
        "attempt_count" integer NOT NULL DEFAULT 0,
        "max_attempts" integer NOT NULL DEFAULT 5,
        "lease_owner" text NULL,
        "lease_expires_at" timestamptz NULL,
        "wakeup_at" timestamptz NULL,
        "dead_lettered_at" timestamptz NULL,
        "dead_letter_reason" text NULL,
        "started_at" timestamptz NULL,
        "completed_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_durable_workflows_tenant_name_idem" UNIQUE ("tenant_id", "workflow_name", "idempotency_key")
      )
    `);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        ADD COLUMN IF NOT EXISTS "wakeup_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "dead_lettered_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "dead_letter_reason" text NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        DROP CONSTRAINT IF EXISTS "durable_workflows_status_check"
    `);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        ADD CONSTRAINT "durable_workflows_status_check"
        CHECK ("status" IN ('PENDING', 'RUNNING', 'SLEEPING', 'COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED'))
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_durable_workflows_recovery"
        ON "durable_workflows" ("tenant_id", "status", "lease_expires_at")
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_durable_workflows_sleep_dlq"
        ON "durable_workflows" ("tenant_id", "status", "wakeup_at")
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "durable_workflow_steps" (
        "id" uuid PRIMARY KEY,
        "tenant_id" uuid NOT NULL,
        "workflow_id" uuid NOT NULL REFERENCES "durable_workflows"("id") ON DELETE CASCADE,
        "step_key" text NOT NULL,
        "step_index" integer NOT NULL,
        "status" text NOT NULL CHECK ("status" IN ('RUNNING', 'COMPLETED', 'FAILED')),
        "output_json" jsonb NULL,
        "error_message" text NULL,
        "attempt_count" integer NOT NULL DEFAULT 1,
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "completed_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_durable_workflow_steps_tenant_wf_key" UNIQUE ("tenant_id", "workflow_id", "step_key")
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_durable_workflow_steps_workflow"
        ON "durable_workflow_steps" ("tenant_id", "workflow_id", "step_index")
    `);

    await queryRunner.query(`ALTER TABLE "durable_workflows" ENABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE "durable_workflows" FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflows_tenant_isolation" ON "durable_workflows"`);
    await queryRunner.query(`
      CREATE POLICY "durable_workflows_tenant_isolation" ON "durable_workflows"
        USING ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    `);

    await queryRunner.query(`ALTER TABLE "durable_workflow_steps" ENABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE "durable_workflow_steps" FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflow_steps_tenant_isolation" ON "durable_workflow_steps"`);
    await queryRunner.query(`
      CREATE POLICY "durable_workflow_steps_tenant_isolation" ON "durable_workflow_steps"
        USING ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roxira_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "durable_workflows", "durable_workflow_steps" TO roxira_app;
        END IF;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflow_steps_tenant_isolation" ON "durable_workflow_steps"`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflow_steps" NO FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflow_steps" DISABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflows_tenant_isolation" ON "durable_workflows"`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflows" NO FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflows" DISABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_durable_workflow_steps_workflow"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "durable_workflow_steps"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_durable_workflows_sleep_dlq"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_durable_workflows_recovery"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "durable_workflows"`);
  }
}
