/**
 * Issuing or settling an invoice into a locked accounting period is refused synchronously with
 * 423 and nothing is saved or queued (#1605). Runs as roxira_app (NOSUPERUSER NOBYPASSRLS).
 * Skipped unless ROXIRA_TEST_PG_HOST is set:
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55441 npx jest modules/invoicing/invoicing.period-lock.pg.spec.ts
 */
import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { CurrencyService } from '../currency/services/currency.service';
import { PeriodLockedException } from '../accounting/exceptions/ledger.exceptions';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { InvoiceEntity } from './entities/invoice.entity';
import { InvoiceDirection } from './enums/invoice-kind.enum';
import { InvoiceStatus } from './enums/invoice-status.enum';
import { InvoicingRepository } from './repositories/invoicing.repository';
import { InvoicingService } from './services/invoicing.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';
import { noopDimensionService } from '../accounting/testing/noop-dimension-service';

describePg('invoice issue in a locked period (PostgreSQL, roxira_app)', () => {
  let testDb: TestDatabaseContext;
  let accounting: AccountingService;
  let invoicing: InvoicingService;
  let repo: InvoicingRepository;
  const queued: Array<{ job: string; event: { invoiceId: string; status: string } }> = [];
  let n = 0;

  // The service dates an invoice "now" (issuedAt/paidAt). Lock a window around a single `now` taken
  // once, so the range surely contains the invoice date and does not depend on the calendar year.
  const now = new Date();
  const day = (offsetDays: number) =>
    new Date(now.getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const lockRange = { periodStart: day(-30), periodEnd: day(30), reason: 'period close' };

  const draft = (tenantId = T1) =>
    invoicing.create(tenantId, {
      taxInvoiceNumber: `LOCK-${++n}`,
      direction: InvoiceDirection.SALE,
      status: InvoiceStatus.DRAFT,
      sellerInfo: { name: 'فروشنده' },
      buyerInfo: { name: 'خریدار' },
      items: [{ description: 'کالا', quantity: 1, unitPrice: 1000, vatRate: 10 }],
    });
  const vouchers = async () =>
    Number((await testDb.rawQuery('SELECT COUNT(*)::int AS c FROM fin_journal_entries'))[0].c);

  beforeAll(async () => {
    testDb = await createTestDatabase('inv_lock');
    // The real CurrencyService (same rounding and rate signatures as production), not a hand mock.
    const currency = new CurrencyService({
      get: (_key: string, defaultVal: string) => defaultVal,
    } as unknown as ConfigService);
    accounting = new AccountingService(new AccountingRepository(testDb.scope), currency, undefined, undefined, noopDimensionService);
    repo = new InvoicingRepository(testDb.app.getRepository(InvoiceEntity), testDb.app, testDb.scope);
    const queue = {
      add: async (job: string, event: { invoiceId: string; status: string }) => {
        queued.push({ job, event });
      },
    };
    invoicing = new InvoicingService(
      repo, currency, undefined, undefined, undefined, queue as never,
      undefined, undefined, undefined, accounting,
    );
    await testDb.rawQuery(
      `INSERT INTO "tenants" ("id", "name", "slug") VALUES ($1, 'الف', 'tenant-a'), ($2, 'ب', 'tenant-b') ON CONFLICT DO NOTHING`,
      [T1, T2],
    );
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('runs as the non-superuser roxira_app', async () => {
    const [role] = await testDb.app.query(
      `SELECT r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(role.rolsuper).toBe(false);
    expect(role.rolbypassrls).toBe(false);
  });

  it('locked period: PATCH status=ISSUED is refused with 423, the invoice stays DRAFT, nothing is queued or posted', async () => {
    const inv = await draft();
    const lock = await accounting.lockPeriod(T1, 'user-1', lockRange);
    queued.length = 0;
    const before = await vouchers();

    const error = await invoicing.update(T1, inv.id, { status: InvoiceStatus.ISSUED }).catch((e) => e);
    expect(error).toBeInstanceOf(PeriodLockedException);
    expect(error.getStatus()).toBe(423);

    const after = await repo.findById(T1, inv.id);
    expect(after?.status).toBe(InvoiceStatus.DRAFT);
    expect(after?.issuedAt).toBeNull();
    expect(after?.journalEntryId).toBeNull();
    expect(queued).toEqual([]);
    expect(await vouchers()).toBe(before);

    // Same refusal for create-as-ISSUED (API / POS / import path), direct pay, and PATCH to PAID.
    await expect(
      invoicing.create(T1, {
        taxInvoiceNumber: `LOCK-${++n}`,
        direction: InvoiceDirection.SALE,
        status: InvoiceStatus.ISSUED,
        sellerInfo: { name: 's' },
        buyerInfo: { name: 'b' },
        items: [{ description: 'x', quantity: 1, unitPrice: 10, vatRate: 10 }],
      }),
    ).rejects.toBeInstanceOf(PeriodLockedException);
    await expect(invoicing.pay(T1, inv.id)).rejects.toBeInstanceOf(PeriodLockedException);
    await expect(invoicing.update(T1, inv.id, { status: InvoiceStatus.PAID })).rejects.toBeInstanceOf(PeriodLockedException);
    expect((await repo.findById(T1, inv.id))?.status).toBe(InvoiceStatus.DRAFT);
    expect(queued).toEqual([]);

    // Another tenant is not affected by T1's lock.
    const other = await draft(T2);
    await expect(invoicing.update(T2, other.id, { status: InvoiceStatus.ISSUED })).resolves.toMatchObject({
      status: InvoiceStatus.ISSUED,
    });

    // Unlocking reopens the period: the same invoice now issues and is queued for posting.
    await accounting.unlockPeriod(T1, 'user-1', lock.id, { reason: 'late invoice' });
    queued.length = 0;
    const issued = await invoicing.update(T1, inv.id, { status: InvoiceStatus.ISSUED });
    expect(issued.status).toBe(InvoiceStatus.ISSUED);
    expect(queued.map((q) => q.event.status)).toEqual([InvoiceStatus.ISSUED]);
  });

  it('unlocked period: issue works as before (ISSUED, issuedAt set, queued)', async () => {
    const inv = await draft();
    queued.length = 0;
    const issued = await invoicing.update(T1, inv.id, { status: InvoiceStatus.ISSUED });
    expect(issued.status).toBe(InvoiceStatus.ISSUED);
    expect(issued.issuedAt).not.toBeNull();
    expect(queued).toHaveLength(1);
  });
});
