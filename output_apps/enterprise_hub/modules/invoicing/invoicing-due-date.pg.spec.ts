/**
 * Real PostgreSQL integration test for invoice dueDate, isOverdue, and outstandingAmount (#349):
 * - Runs as NOSUPERUSER NOBYPASSRLS (`roxira_app`).
 * - Verifies `due_date` persistence, bigint-string `outstandingAmount` (0 for PAID),
 *   and `findAll({ overdue: true })` filtering with tenant isolation.
 */
import { Currency } from '../currency/enums/currency.enum';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as TENANT_A,
  TEST_T2 as TENANT_B,
} from '../../test/support/test-pg';
import { InvoiceEntity } from './entities/invoice.entity';
import { InvoiceStatus } from './enums/invoice-status.enum';
import { InvoicingRepository } from './repositories/invoicing.repository';
import { InvoicingService } from './services/invoicing.service';

describePg('Invoice dueDate and outstandingAmount on PostgreSQL (NOSUPERUSER NOBYPASSRLS)', () => {
  let testDb: TestDatabaseContext;
  let repo: InvoicingRepository;
  let service: InvoicingService;

  beforeAll(async () => {
    testDb = await createTestDatabase('t349duedate');

    await testDb.rawQuery(
      `INSERT INTO "tenants" ("id", "name", "slug") VALUES
       ($1, 'Tenant A', 'tenant-a-duedate'),
       ($2, 'Tenant B', 'tenant-b-duedate')
       ON CONFLICT DO NOTHING`,
      [TENANT_A, TENANT_B],
    );

    repo = new InvoicingRepository(
      testDb.app.getRepository(InvoiceEntity),
      testDb.app,
      testDb.scope,
    );

    const currencyService = {
      getRate: () => 1,
      round: (val: number) => val,
    };

    service = new InvoicingService(
      repo,
      currencyService as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        generalRate: () => 0.1,
        resolve: () => 0.1,
      } as any,
      undefined,
      {
        isPeriodLocked: async () => false,
      } as any,
    );
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('persists dueDate, computes string minor-unit outstandingAmount, and filters overdue invoices', async () => {
    const overdueIssued = await service.create(TENANT_A, {
      sellerInfo: { name: 'فروشنده الف' },
      buyerInfo: { name: 'خریدار ۱' },
      status: InvoiceStatus.ISSUED,
      dueDate: '2020-01-15',
      currency: Currency.IRR,
      items: [{ description: 'کالای سررسید گذشته', quantity: 1, unitPrice: 1000, vatRate: 0.1 }],
    });

    expect(overdueIssued.dueDate).toBe('2020-01-15');
    expect(overdueIssued.isOverdue).toBe(true);
    expect(typeof overdueIssued.outstandingAmount).toBe('string');
    expect(overdueIssued.outstandingAmount).toBe('110000');

    const futureIssued = await service.create(TENANT_A, {
      sellerInfo: { name: 'فروشنده الف' },
      buyerInfo: { name: 'خریدار ۲' },
      status: InvoiceStatus.ISSUED,
      dueDate: '2099-12-31',
      currency: Currency.IRR,
      items: [{ description: 'کالای آتی', quantity: 1, unitPrice: 500, vatRate: 0.1 }],
    });

    expect(futureIssued.isOverdue).toBe(false);
    expect(futureIssued.outstandingAmount).toBe('55000');

    const paidPast = await service.create(TENANT_A, {
      sellerInfo: { name: 'فروشنده الف' },
      buyerInfo: { name: 'خریدار ۳' },
      status: InvoiceStatus.PAID,
      dueDate: '2020-01-10',
      currency: Currency.IRR,
      items: [{ description: 'کالای پرداخت‌شده', quantity: 1, unitPrice: 500, vatRate: 0.1 }],
    });

    expect(paidPast.isOverdue).toBe(false);
    expect(paidPast.outstandingAmount).toBe('0');

    const overdueListA = await service.findAll(TENANT_A, {
      page: 1,
      limit: 20,
      overdue: true,
    });
    expect(overdueListA.data.map((i) => i.id)).toEqual([overdueIssued.id]);

    const overdueListB = await service.findAll(TENANT_B, {
      page: 1,
      limit: 20,
      overdue: true,
    });
    expect(overdueListB.total).toBe(0);
    expect(overdueListB.data).toEqual([]);

    const paidOverdueA = await service.findAll(TENANT_A, {
      page: 1,
      limit: 20,
      status: InvoiceStatus.PAID,
      overdue: true,
    });
    expect(paidOverdueA.total).toBe(0);
    expect(paidOverdueA.data).toEqual([]);

    const searchOverdueA = await service.findAll(TENANT_A, {
      page: 1,
      limit: 20,
      search: 'خریدار',
      overdue: true,
    });
    expect(searchOverdueA.data.map((i) => i.id)).toEqual([overdueIssued.id]);
  });
});
