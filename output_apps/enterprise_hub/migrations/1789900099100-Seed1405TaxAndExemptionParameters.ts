import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Seeds default-pack 1405 statutory tax and exemption parameters (`tenant_id IS NULL`):
 * - Art. 101 / Art. 57 annual business & rental exemption ceiling: 2,800,000,000 IRR
 * - Art. 101 Note 1 civil partnership exemption cap: max 2 exemptions (5,600,000,000 IRR total)
 * - Doctor fee withholding rate (0.10) and Art. 199 late-remittance rates (0.10 + 0.025/month)
 *
 * Self-contained under migrations/ so deployment builds do not cross-import module code.
 */
const ROWS: ReadonlyArray<[key: string, value: number | string, source: string]> = [
  [
    'income_exemption_ceiling_art57_art101',
    2_800_000_000,
    'احکام مالیاتی بودجه ۱۴۰۵ (بند ۱-۵-۲) و ماده ۱۰۱ - بسته پیش‌فرض',
  ],
  [
    'civil_partnership_max_exemptions',
    2,
    'تبصره ۱ ماده ۱۰۱ (حداکثر دو معافیت مشارکت مدنی) - بسته پیش‌فرض',
  ],
  [
    'doctor_fee_withholding_rate',
    '0.1',
    'احکام بودجه ۱۴۰۵ و ماده ۱۶۳ (کسر علی‌الحساب ۱۰٪ حق‌الزحمه پزشکان) - بسته پیش‌فرض',
  ],
  [
    'withholding_late_penalty_rate',
    '0.1',
    'ماده ۱۹۹ (جریمه ۱۰٪ مالیات پرداخت‌نشده؛ در قراردادهای ماده ۱۶۳ اعمال نمی‌شود) - بسته پیش‌فرض',
  ],
  [
    'withholding_late_penalty_monthly_rate',
    '0.025',
    'ماده ۱۹۹ (جریمه ۲٫۵٪ ماهانه تأخیر ایصال؛ در قراردادهای ماده ۱۶۳ اعمال نمی‌شود) - بسته پیش‌فرض',
  ],
];

export class Seed1405TaxAndExemptionParameters1789900099100 implements MigrationInterface {
  name = 'Seed1405TaxAndExemptionParameters1789900099100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "statutory_parameters" NO FORCE ROW LEVEL SECURITY`);
    try {
      for (const [key, value, source] of ROWS) {
        await q.query(
          `INSERT INTO "statutory_parameters"
             ("tenant_id", "country", "fiscal_year", "param_key", "effective_from", "value",
              "unclear", "source", "source_kind", "verified", "created_by")
           VALUES (NULL, 'IR', 1405, $1, '2026-03-21', $2::jsonb, false, $3, 'REPORT', false, 'migration')
           ON CONFLICT DO NOTHING`,
          [key, JSON.stringify(value), source],
        );
      }
    } finally {
      await q.query(`ALTER TABLE "statutory_parameters" FORCE ROW LEVEL SECURITY`);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "statutory_parameters" NO FORCE ROW LEVEL SECURITY`);
    try {
      for (const [key] of ROWS) {
        await q.query(
          `DELETE FROM "statutory_parameters"
            WHERE "tenant_id" IS NULL
              AND "country" = 'IR'
              AND "fiscal_year" = 1405
              AND "param_key" = $1
              AND "effective_from" = '2026-03-21'
              AND "created_by" = 'migration'`,
          [key],
        );
      }
    } finally {
      await q.query(`ALTER TABLE "statutory_parameters" FORCE ROW LEVEL SECURITY`);
    }
  }
}
