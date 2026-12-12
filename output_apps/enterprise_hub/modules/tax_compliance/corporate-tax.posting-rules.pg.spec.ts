/**
 * Corporate tax provision posting-rules parity against real PostgreSQL under `roxira_app`
 * (`NOSUPERUSER NOBYPASSRLS`, FORCE RLS). Skipped unless `ROXIRA_TEST_PG_HOST` is set.
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55458 npx jest modules/tax_compliance/corporate-tax.posting-rules.pg.spec.ts --runInBand
 */
import 'reflect-metadata';
import { AccountLevel, AccountType } from '../accounting/enums/accounting.enum';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { AuditService } from '../access/services/audit.service';
import { CurrencyService } from '../currency/services/currency.service';
import { StatutoryRepository } from '../hr/statutory/statutory.repository';
import { StatutoryService } from '../hr/statutory/statutory.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { CorporateTaxService } from './services/corporate-tax.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';

const currencyStub = {
  convert: (value: number) => value,
  round: (value: number) => value,
} as unknown as CurrencyService;

describePg('CorporateTaxService posting rules on PostgreSQL (roxira_app)', () => {
  let testDb: TestDatabaseContext;
  let statutory: StatutoryService;
  let postingRules: PostingRulesService;
  let service: CorporateTaxService;
  let accounting: AccountingService;

  beforeAll(async () => {
    testDb = await createTestDatabase('corptax_pr');
    const statutoryRepo = new StatutoryRepository(testDb.scope);
    statutory = new StatutoryService(
      statutoryRepo,
      { record: async () => undefined } as unknown as AuditService,
    );
    accounting = new AccountingService(
      new AccountingRepository(testDb.scope),
      currencyStub,
    );
    postingRules = new PostingRulesService(
      new PostingRulesRepository(testDb.scope),
      accounting,
    );
    service = new CorporateTaxService(statutoryRepo, undefined, postingRules);

    for (const tenantId of [T1, T2]) {
      const existing = new Set((await accounting.listAccounts(tenantId)).map((a) => a.code));
      for (const acc of [
        { code: '5220', name: 'هزینه مالیات بر درآمد', accountType: AccountType.EXPENSE },
        { code: '2021', name: 'مالیات بر درآمد پرداختنی', accountType: AccountType.LIABILITY },
        { code: '5290', name: 'هزینه مالیات اختصاصی', accountType: AccountType.EXPENSE },
        { code: '2090', name: 'ذخیره مالیات اختصاصی', accountType: AccountType.LIABILITY },
      ]) {
        if (!existing.has(acc.code)) {
          await accounting.createAccount(tenantId, {
            ...acc,
            level: AccountLevel.MOEIN,
          } as never);
        }
      }
      await statutory.setValue(tenantId, 'actor-1', {
        fiscalYear: 1405,
        key: 'corporate_tax_rate',
        value: '0.25',
        source: 'test',
        verified: false,
      });
      await statutory.setValue(tenantId, 'actor-1', {
        fiscalYear: 1405,
        key: 'corporate_tax_effective_floor',
        value: '0.1',
        source: 'test',
        verified: false,
      });
    }
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  }, 60_000);

  it('proposes defaults 5220/2021 without posting, honors tenant mappings with RLS isolation, and refuses zero provision', async () => {
    const [roleRow] = await testDb.app.query(
      'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(roleRow.current_user).toBe('roxira_app');
    expect(roleRow.rolsuper).toBe(false);
    expect(roleRow.rolbypassrls).toBe(false);

    const [{ cnt: beforeCount }] = await testDb.rawQuery<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM fin_journal_entries WHERE tenant_id = $1',
      [T1],
    );
    const defaultPreview = await service.preview(T1, {
      fiscalYear: 1405,
      accountingProfit: '1000000000',
      nonDeductibleAdditions: '0',
      exemptIncomeAndDeductions: '0',
      lossesBroughtForward: '0',
    });
    expect(defaultPreview.voucher).toEqual({
      posted: false,
      lines: [
        {
          accountCode: '5220',
          debit: '250000000.00',
          credit: '0.00',
          description: 'هزینه مالیات بر درآمد',
        },
        {
          accountCode: '2021',
          debit: '0.00',
          credit: '250000000.00',
          description: 'مالیات بر درآمد پرداختنی',
        },
      ],
    });
    const [{ cnt: afterCount }] = await testDb.rawQuery<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM fin_journal_entries WHERE tenant_id = $1',
      [T1],
    );
    expect(afterCount).toBe(beforeCount);

    await postingRules.setMapping(T1, 'tax.provision', 'income_tax_expense', '5290');
    await postingRules.setMapping(T1, 'tax.provision', 'income_tax_payable', '2090');

    const t1Mapped = await service.preview(T1, {
      fiscalYear: 1405,
      accountingProfit: '1000000000',
      nonDeductibleAdditions: '0',
      exemptIncomeAndDeductions: '0',
      lossesBroughtForward: '0',
    });
    expect(t1Mapped.voucher.lines.map((l) => l.accountCode)).toEqual(['5290', '2090']);

    // T2 stays isolated from T1's role mapping under FORCE RLS.
    const t2Default = await service.preview(T2, {
      fiscalYear: 1405,
      accountingProfit: '1000000000',
      nonDeductibleAdditions: '0',
      exemptIncomeAndDeductions: '0',
      lossesBroughtForward: '0',
    });
    expect(t2Default.voucher.lines.map((l) => l.accountCode)).toEqual(['5220', '2021']);

    await expect(service.proposeProvision(T1, 0n, 1405)).rejects.toMatchObject({
      code: 'EMPTY_VOUCHER',
      message: 'سند ذخیره مالیات بر درآمد مبلغی برای ثبت ندارد.',
    });
  });
});
