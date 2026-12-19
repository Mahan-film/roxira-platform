import 'reflect-metadata';
import { CurrencyService } from '../currency/services/currency.service';
import { TenantProvisioningService } from '../tenants/services/tenant-provisioning.service';
import { Currency } from '../currency/enums/currency.enum';
import { DEFAULT_CHART_OF_ACCOUNTS } from './constants/accounting.constants';
import { AccountingRepository } from './repositories/accounting.repository';
import { AccountingService } from './services/accounting.service';
import { ChartTemplateService } from './services/chart-template.service';
import { createTestDatabase, describePg, TestDatabaseContext, TEST_T1 as T1, TEST_T2 as T2 } from '../../test/support/test-pg';
import { noopDimensionService } from './testing/noop-dimension-service';

/** #1614: a new company starts with the default 4-level chart, by sign-up hook or by first use. */
describePg('Default 4-level chart at sign-up (#1614)', () => {
  let testDb: TestDatabaseContext;
  let repo: AccountingRepository;
  let accounting: AccountingService;
  let templates: ChartTemplateService;
  let provisioning: TenantProvisioningService;

  const perLevel = async (tenant: string): Promise<Record<string, number>> => {
    const rows: Array<{ level: string | null; n: string }> = await testDb.rawQuery(
      `SELECT level, count(*) AS n FROM fin_chart_of_accounts WHERE tenant_id = $1 GROUP BY level`,
      [tenant],
    );
    return Object.fromEntries(rows.map((r) => [r.level ?? 'NONE', Number(r.n)]));
  };

  beforeAll(async () => {
    testDb = await createTestDatabase('defchart');
    const currency = { convert: (v: number) => v, round: (v: number) => v } as unknown as CurrencyService;
    repo = new AccountingRepository(testDb.scope);
    provisioning = new TenantProvisioningService();
    accounting = new AccountingService(repo, currency, undefined, undefined, noopDimensionService);
    templates = new ChartTemplateService(repo, provisioning);
    templates.onModuleInit();
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('the provisioning hook gives a fresh tenant 6 GROUP, 12 KOL, 65 MOEIN, 2 TAFSILI with a parent chain', async () => {
    await provisioning.run(T1);
    expect(await perLevel(T1)).toEqual({ GROUP: 6, KOL: 12, MOEIN: 65, TAFSILI: 2 });
    const accounts = await accounting.listAccounts(T1);
    expect(accounts).toHaveLength(85);
    const byCode = new Map(accounts.map((a) => [a.code, a]));
    // 1011 (moein) -> 101 (kol) -> 10 (group) -> no parent
    const moein = byCode.get('1011');
    expect(moein?.level).toBe('MOEIN');
    const kol = byCode.get(moein!.parentCode!);
    expect(kol?.level).toBe('KOL');
    const group = byCode.get(kol!.parentCode!);
    expect(group?.level).toBe('GROUP');
    expect(group?.parentCode).toBeNull();
  });

  it('is idempotent: a second run and a later template apply add nothing', async () => {
    await provisioning.run(T1);
    expect(await accounting.listAccounts(T1)).toHaveLength(85);
    expect(await templates.apply(T1, 'iran-trading')).toEqual({ added: 0, classified: 0 });
    expect(await templates.applyDefaultIfEmpty(T1)).toEqual({ added: 0, classified: 0 });
  });

  it('the lazy first-use seed applies the same 4-level chart to a company with no accounts', async () => {
    expect(await perLevel(T2)).toEqual({});
    const accounts = await accounting.listAccounts(T2);
    expect(accounts).toHaveLength(85);
    expect(await perLevel(T2)).toEqual({ GROUP: 6, KOL: 12, MOEIN: 65, TAFSILI: 2 });
  });

  it('leaves a company that already has accounts untouched (legacy flat chart)', async () => {
    const legacy = '33333333-3333-4333-8333-333333333333';
    await repo.insertMissingAccounts(
      legacy,
      DEFAULT_CHART_OF_ACCOUNTS.map((a) => ({ code: a.code, name: a.name, accountType: a.accountType, currency: Currency.IRR, balance: '0' })),
    );
    expect(await templates.applyDefaultIfEmpty(legacy)).toEqual({ added: 0, classified: 0 });
    expect(await accounting.listAccounts(legacy)).toHaveLength(DEFAULT_CHART_OF_ACCOUNTS.length);
    expect(await perLevel(legacy)).toEqual({ NONE: DEFAULT_CHART_OF_ACCOUNTS.length });
  });
});
