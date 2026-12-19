import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Lane 1 Hardening (H4): Complete 143/143 leading tenant_id B-tree index
 * coverage across all FORCE ROW LEVEL SECURITY tables.
 *
 * Uses bounded local lock_timeout (5s) and statement_timeout (30s) inside
 * TypeORM's default migration transaction mode (matching 1789900021000).
 */
export class AddMissingLeadingTenantIndexes1789900150000 implements MigrationInterface {
  public readonly name = 'AddMissingLeadingTenantIndexes1789900150000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s';`);
    await queryRunner.query(`SET LOCAL statement_timeout = '30s';`);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bulk_import_rows_tenant_job"
        ON "bulk_import_rows" ("tenant_id", "job_id");
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_capture_files_tenant_doc"
        ON "capture_files" ("tenant_id", "document_id");
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_capture_vendor_rules_tenant_vendor"
        ON "capture_vendor_rules" ("tenant_id", "vendor_id");
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_fin_balance_reconciliation_log_tenant_reconciled"
        ON "fin_balance_reconciliation_log" ("tenant_id", "reconciled_at" DESC);
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_statutory_parameters_tenant_lookup"
        ON "statutory_parameters" ("tenant_id", "country", "fiscal_year", "param_key", "effective_from");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s';`);
    await queryRunner.query(`SET LOCAL statement_timeout = '30s';`);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_statutory_parameters_tenant_lookup";
    `);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_fin_balance_reconciliation_log_tenant_reconciled";
    `);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_capture_vendor_rules_tenant_vendor";
    `);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_capture_files_tenant_doc";
    `);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_bulk_import_rows_tenant_job";
    `);
  }
}
