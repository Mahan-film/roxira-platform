import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * افزودن ستون مبلغ مالیات بر ارزش افزوده (`vat_amount`) به جدول صورت وضعیت‌ها (`erp_progress_statements`).
 */
export class AddVatToProgressStatements1789900164000 implements MigrationInterface {
  name = 'AddVatToProgressStatements1789900164000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "erp_progress_statements"
      ADD COLUMN IF NOT EXISTS "vat_amount" numeric(18,2) NOT NULL DEFAULT 0
    `);
    await queryRunner.query(`
      ALTER TABLE "erp_progress_statements" ENABLE ROW LEVEL SECURITY
    `);
    await queryRunner.query(`
      ALTER TABLE "erp_progress_statements" FORCE ROW LEVEL SECURITY
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "erp_progress_statements"
      DROP COLUMN IF EXISTS "vat_amount"
    `);
  }
}
