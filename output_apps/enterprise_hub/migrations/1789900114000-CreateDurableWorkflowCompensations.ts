import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateDurableWorkflowCompensations1789900114000 implements MigrationInterface {
  name = 'CreateDurableWorkflowCompensations1789900114000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "durable_workflow_compensations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "workflow_id" uuid NOT NULL,
        "step_key" varchar(160) NOT NULL,
        "step_order" integer NOT NULL DEFAULT 0,
        "status" varchar(32) NOT NULL DEFAULT 'REGISTERED',
        "external_ref" varchar(255) NULL,
        "error_message" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_durable_workflow_compensations" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_durable_workflow_compensations_wf_step" UNIQUE ("tenant_id", "workflow_id", "step_key")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_durable_wf_comp_tenant_workflow"
      ON "durable_workflow_compensations" ("tenant_id", "workflow_id")
    `);
    await queryRunner.query(`ALTER TABLE "durable_workflow_compensations" ENABLE ROW LEVEL SECURITY`);
    await queryRunner.query(`ALTER TABLE "durable_workflow_compensations" FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(`DROP POLICY IF EXISTS "tenant_isolation_durable_workflow_compensations" ON "durable_workflow_compensations"`);
    await queryRunner.query(`
      CREATE POLICY "tenant_isolation_durable_workflow_compensations"
      ON "durable_workflow_compensations"
      USING ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roxira_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "durable_workflow_compensations" TO roxira_app;
        END IF;
      END
      $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP POLICY IF EXISTS "tenant_isolation_durable_workflow_compensations" ON "durable_workflow_compensations"`,
    );
    await queryRunner.query(
      `ALTER TABLE IF EXISTS "durable_workflow_compensations" NO FORCE ROW LEVEL SECURITY`,
    );
    await queryRunner.query(
      `ALTER TABLE IF EXISTS "durable_workflow_compensations" DISABLE ROW LEVEL SECURITY`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_durable_wf_comp_tenant_workflow"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "durable_workflow_compensations"`);
  }
}
