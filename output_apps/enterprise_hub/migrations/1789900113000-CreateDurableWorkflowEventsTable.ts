import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 4 Durable Workflows migration: adds `waiting_event_key`, `WAITING_EVENT` status,
 * and `durable_workflow_events` table with ENABLE + FORCE ROW LEVEL SECURITY for durable
 * webhook/callback delivery (`ctx.waitForEvent` / `emitWorkflowEvent`).
 */
export class CreateDurableWorkflowEventsTable1789900113000 implements MigrationInterface {
  name = 'CreateDurableWorkflowEventsTable1789900113000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        ADD COLUMN IF NOT EXISTS "waiting_event_key" text NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        DROP CONSTRAINT IF EXISTS "durable_workflows_status_check"
    `);

    await queryRunner.query(`
      ALTER TABLE "durable_workflows"
        ADD CONSTRAINT "durable_workflows_status_check"
        CHECK ("status" IN ('PENDING', 'RUNNING', 'SLEEPING', 'WAITING_EVENT', 'COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED'))
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_durable_workflows_waiting_event"
        ON "durable_workflows" ("tenant_id", "status", "waiting_event_key", "wakeup_at")
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "durable_workflow_events" (
        "id" uuid PRIMARY KEY,
        "tenant_id" uuid NOT NULL,
        "workflow_id" uuid NOT NULL REFERENCES "durable_workflows"("id") ON DELETE CASCADE,
        "event_key" text NOT NULL,
        "payload_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "consumed_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_durable_workflow_events_tenant_wf_key" UNIQUE ("tenant_id", "workflow_id", "event_key")
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_durable_workflow_events_lookup"
        ON "durable_workflow_events" ("tenant_id", "workflow_id", "consumed_at")
    `);

    await queryRunner.query(`ALTER TABLE "durable_workflow_events" ENABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE "durable_workflow_events" FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflow_events_tenant_isolation" ON "durable_workflow_events"`);
    await queryRunner.query(`
      CREATE POLICY "durable_workflow_events_tenant_isolation" ON "durable_workflow_events"
        USING ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roxira_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "durable_workflow_events" TO roxira_app;
        END IF;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);
    await queryRunner.query(`DROP POLICY IF EXISTS "durable_workflow_events_tenant_isolation" ON "durable_workflow_events"`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflow_events" NO FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE IF EXISTS "durable_workflow_events" DISABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_durable_workflow_events_lookup"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "durable_workflow_events"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_durable_workflows_waiting_event"`);
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "durable_workflows"
        DROP CONSTRAINT IF EXISTS "durable_workflows_status_check"
    `);
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "durable_workflows"
        ADD CONSTRAINT "durable_workflows_status_check"
        CHECK ("status" IN ('PENDING', 'RUNNING', 'SLEEPING', 'COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED'))
    `);
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "durable_workflows"
        DROP COLUMN IF EXISTS "waiting_event_key"
    `);
  }
}
