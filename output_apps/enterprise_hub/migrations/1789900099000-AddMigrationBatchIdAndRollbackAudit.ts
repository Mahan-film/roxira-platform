import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * #1650: Stamp nullable `migration_batch_id` on imported-row tables with partial
 * indexes, add `migration_initial_qty` on `inventory_fifo_batches` to detect
 * partial/full FIFO consumption during the rollback window, and record
 * `rolled_back_at` / `rollback_actor_id` on `data_import_batches`.
 */
export class AddMigrationBatchIdAndRollbackAudit1789900099000 implements MigrationInterface {
  name = 'AddMigrationBatchIdAndRollbackAudit1789900099000';

  private readonly stampedTables = [
    'fin_chart_of_accounts',
    'fin_journal_entries',
    'erp_parties',
    'erp_stock_items',
    'inventory_fifo_batches',
    'erp_stock_documents',
    'fin_cheques',
    'invoices',
    'crm_leads',
    'crm_activities',
    'hr_employees',
    'fin_bank_statement_lines',
  ] as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);

    for (const table of this.stampedTables) {
      await queryRunner.query(`
        ALTER TABLE "${table}"
          ADD COLUMN IF NOT EXISTS "migration_batch_id" uuid NULL
      `);
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_${table}_tenant_migration_batch"
          ON "${table}" ("tenant_id", "migration_batch_id")
          WHERE "migration_batch_id" IS NOT NULL
      `);
    }

    await queryRunner.query(`
      ALTER TABLE "inventory_fifo_batches"
        ADD COLUMN IF NOT EXISTS "migration_initial_qty" numeric(12, 2) NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "data_import_batches"
        ADD COLUMN IF NOT EXISTS "rolled_back_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "rollback_actor_id" varchar(128) NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '3s'`);

    await queryRunner.query(`
      ALTER TABLE "data_import_batches"
        DROP COLUMN IF EXISTS "rollback_actor_id",
        DROP COLUMN IF EXISTS "rolled_back_at"
    `);

    await queryRunner.query(`
      ALTER TABLE "inventory_fifo_batches"
        DROP COLUMN IF EXISTS "migration_initial_qty"
    `);

    for (const table of [...this.stampedTables].reverse()) {
      await queryRunner.query(
        `DROP INDEX IF EXISTS "IDX_${table}_tenant_migration_batch"`,
      );
      await queryRunner.query(`
        ALTER TABLE "${table}"
          DROP COLUMN IF EXISTS "migration_batch_id"
      `);
    }
  }
}
