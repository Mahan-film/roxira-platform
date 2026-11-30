import 'reflect-metadata';
import { CalendarService } from '../calendar';
import { CurrencyService } from '../currency/services/currency.service';
import { JournalEntryStatus } from './enums/accounting.enum';
import { AccountingRepository } from './repositories/accounting.repository';
import { FiscalCloseChecklistRepository } from './repositories/fiscal-close-checklist.repository';
import { FiscalYearRepository } from './repositories/fiscal-year.repository';
import { LedgerReportRepository } from './repositories/ledger-report.repository';
import { AccountingService } from './services/accounting.service';
import { FiscalCloseChecklistService } from './services/fiscal-close-checklist.service';
import { FiscalYearService } from './services/fiscal-year.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';
import { noopDimensionService } from './testing/noop-dimension-service';

describePg('Fiscal year pre-close checklist on PostgreSQL (roxira_app, RLS)', () => {
  let testDb: TestDatabaseContext;
  let accounting: AccountingService;
  let checklist: FiscalCloseChecklistService;
  let years: FiscalYearService;
  let yearId = 0;

  const pair = (entryNumber: string, day: string, status?: JournalEntryStatus) =>
    ({
      entryNumber,
      date: `${day}T12:00:00.000Z`,
      description: 'checklist test',
      lines: [
        { accountCode: '1010', debit: '10.00' },
        { accountCode: '4010', credit: '10.00' },
      ],
      ...(status ? { status } : {}),
    }) as never;
  const codes = async (tenant: string, id: number, only: 'failing' | 'all' = 'failing') =>
    (await checklist.forYear(tenant, id)).items
      .filter((i) => only === 'all' || !i.ok)
      .map((i) => i.code);

  beforeAll(async () => {
    testDb = await createTestDatabase('fcl');
    const currency = { convert: (v: number) => v, round: (v: number) => v } as unknown as CurrencyService;
    const repo = new AccountingRepository(testDb.scope);
    accounting = new AccountingService(repo, currency, undefined, undefined, noopDimensionService);
    const calendar = new CalendarService();
    const fiscal = new FiscalYearRepository(testDb.app);
    checklist = new FiscalCloseChecklistService(
      new FiscalCloseChecklistRepository(testDb.scope),
      fiscal,
      calendar,
    );
    years = new FiscalYearService(
      repo,
      fiscal,
      new LedgerReportRepository(testDb.scope),
      accounting,
      calendar,
      checklist,
    );
    await accounting.createJournalEntry(T1, {
      entryNumber: 'SEED',
      date: '2026-04-01T12:00:00.000Z',
      description: 'seed',
      lines: [
        { accountCode: '1010', debit: '1000.00' },
        { accountCode: '3010', credit: '1000.00' },
      ],
    } as never);
    yearId = (await years.create(T1, { name: '1405', startDate: '2026-03-21', endDate: '2027-03-20' })).id;
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('is clean for a year with only posted, balanced entries', async () => {
    const result = await checklist.forYear(T1, yearId);
    expect(result.closeable).toBe(true);
    expect(await codes(T1, yearId)).toEqual(['PERIODS_UNLOCKED']);
    expect(result.items.map((i) => i.code)).toEqual([
      'DRAFT_VOUCHERS',
      'UNBALANCED_ENTRIES',
      'UNMATCHED_BANK_LINES',
      'UNDEPRECIATED_ASSETS',
      'OPEN_INVOICES',
      'UNRECONCILED_CHEQUES',
      'PERIODS_UNLOCKED',
    ]);
  });

  it('shows a draft voucher as blocking and refuses the close with 409 and the failing codes', async () => {
    const draft = await accounting.createJournalEntry(T1, pair('DRAFT-1', '2026-08-10', JournalEntryStatus.DRAFT));
    const result = await checklist.forYear(T1, yearId);
    expect(result.closeable).toBe(false);
    expect(result.items.find((i) => i.code === 'DRAFT_VOUCHERS')).toMatchObject({
      ok: false,
      count: 1,
      blocking: true,
    });

    await expect(years.close(T1, 'u', yearId, {})).rejects.toMatchObject({
      status: 409,
      response: { failingCodes: ['DRAFT_VOUCHERS'] },
    });
    const [{ status }] = await testDb.rawQuery(`SELECT status FROM fin_fiscal_years WHERE id = $1`, [yearId]);
    expect(status).toBe('OPEN');

    // Another tenant's draft in the same dates never counts for T1.
    await accounting.createJournalEntry(T2, pair('T2-DRAFT', '2026-08-11', JournalEntryStatus.DRAFT));
    expect((await checklist.forYear(T1, yearId)).items.find((i) => i.code === 'DRAFT_VOUCHERS')?.count).toBe(1);

    await accounting.deleteVoucher(T1, draft.id);
    expect((await checklist.forYear(T1, yearId)).closeable).toBe(true);
  });

  it('turns ok again when the draft is posted instead of deleted', async () => {
    const draft = await accounting.createJournalEntry(T1, pair('DRAFT-2', '2026-09-10', JournalEntryStatus.DRAFT));
    expect(await codes(T1, yearId)).toContain('DRAFT_VOUCHERS');
    await accounting.changeVoucherStatus(T1, draft.id, JournalEntryStatus.POSTED);
    expect(await codes(T1, yearId)).not.toContain('DRAFT_VOUCHERS');
    expect((await checklist.forYear(T1, yearId)).closeable).toBe(true);
  });

  it('does not let another tenant read the checklist of this tenant year', async () => {
    await expect(checklist.forYear(T2, yearId)).rejects.toMatchObject({ status: 404 });
  });

  it('closes once the checklist has no blocking item', async () => {
    const result = await years.close(T1, 'u', yearId, {
      nextYear: { name: '1406', startDate: '2027-03-21', endDate: '2028-03-19' },
    });
    expect(result.year.status).toBe('CLOSED');
    const after = await checklist.forYear(T1, yearId);
    expect(after.items.find((i) => i.code === 'PERIODS_UNLOCKED')).toMatchObject({ ok: true, count: 0 });
  }, 60000);
});
