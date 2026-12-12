import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { AccountType } from '../accounting/enums/accounting.enum';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { CurrencyService } from '../currency/services/currency.service';
import { FifoBatchEntity } from '../inventory/entities/fifo-batch.entity';
import { StockItemEntity } from '../inventory/entities/stock-item.entity';
import { WarehouseEntity } from '../inventory/entities/warehouse.entity';
import { InventoryRepository } from '../inventory/repositories/inventory.repository';
import { StockDocumentsRepository } from '../inventory/repositories/stock-documents.repository';
import { InventoryService } from '../inventory/services/inventory.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';
import { InvoiceEntity } from './entities/invoice.entity';
import { InvoiceDirection, InvoiceSubject } from './enums/invoice-kind.enum';
import { InvoiceStatus } from './enums/invoice-status.enum';
import { InvoicingRepository } from './repositories/invoicing.repository';
import { InvoicePostingService } from './services/invoice-posting.service';

const SKU = 'FIFO-RET-1';

describePg('FIFO consumed-layer return netting with COGS variance (roxira_app)', () => {
  let testDb: TestDatabaseContext;
  let invoicing: InvoicingRepository;
  let posting: InvoicePostingService;
  let inventory: InventoryService;
  let seq = 0;

  beforeAll(async () => {
    testDb = await createTestDatabase('fifo_return');
    const ds = testDb.app;
    const scope = testDb.scope;
    const accounting = new AccountingService(
      new AccountingRepository(scope),
      { convert: (v: number) => v, round: (v: number) => v } as unknown as CurrencyService,
    );
    inventory = new InventoryService(
      new InventoryRepository(
        ds.getRepository(WarehouseEntity),
        ds.getRepository(StockItemEntity),
        ds.getRepository(FifoBatchEntity),
        ds,
        scope,
      ),
    );
    invoicing = new InvoicingRepository(ds.getRepository(InvoiceEntity), ds);
    posting = new InvoicePostingService(
      invoicing,
      inventory,
      accounting,
      new PostingRulesService(new PostingRulesRepository(scope), accounting),
      new StockDocumentsRepository(ds),
    );
    const types: Record<string, AccountType> = {
      دارایی: AccountType.ASSET,
      بدهی: AccountType.LIABILITY,
      سرمایه: AccountType.EQUITY,
      درآمد: AccountType.REVENUE,
      هزینه: AccountType.EXPENSE,
    };
    const csv = fs.readFileSync(
      path.join(__dirname, '../../../../e2e/fixtures/sample-company/chart-of-accounts.csv'),
      'utf8',
    );
    await new AccountingRepository(scope).insertMissingAccounts(
      T1,
      csv
        .split(/\r?\n/)
        .slice(1)
        .filter(Boolean)
        .map((line) => {
          const [code, name, type] = line.split(',');
          return { code, name, accountType: types[type], currency: 'IRR' as never, balance: '0' };
        }),
    );
    await inventory.createStockItem(T1, { sku: SKU, barcode: SKU, name: 'FIFO Return Item' } as never);
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  const make = (over: Partial<InvoiceEntity>) =>
    invoicing.create(T1, {
      taxInvoiceNumber: `FR-${++seq}`,
      sellerInfo: { name: 'Supplier' },
      buyerInfo: { name: 'Buyer' },
      currency: 'IRR' as never,
      totalDiscount: 0,
      status: InvoiceStatus.ISSUED,
      issuedAt: new Date(`2026-09-${String(10 + seq).padStart(2, '0')}T12:00:00Z`),
      ...over,
    } as Partial<InvoiceEntity>);

  const post = (id: string) =>
    posting.postIssued({ tenantId: T1, invoiceId: id, status: InvoiceStatus.ISSUED });

  const balance = async (code: string) =>
    testDb.scope.run(T1, async (em) => {
      const rows = (await em.query(
        'SELECT balance FROM fin_chart_of_accounts WHERE tenant_id=$1 AND code=$2',
        [T1, code],
      )) as Array<{ balance: string }>;
      return rows.length ? Number(rows[0].balance) : 0;
    });

  it('nets purchase return across consumed FIFO layers to COGS variance and handles sales return', async () => {
    const p1 = await make({
      direction: InvoiceDirection.PURCHASE,
      subject: InvoiceSubject.ORIGINAL,
      totalAmount: 1000,
      totalTax: 100,
      finalPayable: 1100,
      items: [{ itemId: 1, sku: SKU, description: 'P1', quantity: 10, unitPrice: 100, discount: 0, vatRate: 0.1, tax: 100, total: 1100 }],
    });
    await post(p1.id);

    const s1 = await make({
      direction: InvoiceDirection.SALE,
      subject: InvoiceSubject.ORIGINAL,
      totalAmount: 1600,
      totalTax: 160,
      finalPayable: 1760,
      items: [{ itemId: 1, sku: SKU, description: 'S1', quantity: 8, unitPrice: 200, discount: 0, vatRate: 0.1, tax: 160, total: 1760 }],
    });
    await post(s1.id);

    const p2 = await make({
      direction: InvoiceDirection.PURCHASE,
      subject: InvoiceSubject.ORIGINAL,
      totalAmount: 1500,
      totalTax: 150,
      finalPayable: 1650,
      items: [{ itemId: 1, sku: SKU, description: 'P2', quantity: 10, unitPrice: 150, discount: 0, vatRate: 0.1, tax: 150, total: 1650 }],
    });
    await post(p2.id);

    const pr = await make({
      direction: InvoiceDirection.PURCHASE,
      subject: InvoiceSubject.RETURN,
      relatedInvoiceId: p1.id,
      totalAmount: 500,
      totalTax: 50,
      finalPayable: 550,
      items: [{ itemId: 1, sku: SKU, description: 'PR1', quantity: 5, unitPrice: 100, discount: 0, vatRate: 0.1, tax: 50, total: 550 }],
    });
    await post(pr.id);

    // FIFO issued 2@100 + 3@150 = 650 vs return net 500 => COGS variance +150; remaining stock 7@150 = 1050
    expect(await balance('5101')).toBe(950);
    expect(await balance('1301')).toBe(1050);
    expect(await balance('2101')).toBe(-2200);

    const sr = await make({
      direction: InvoiceDirection.SALE,
      subject: InvoiceSubject.RETURN,
      relatedInvoiceId: s1.id,
      totalAmount: 400,
      totalTax: 40,
      finalPayable: 440,
      items: [{ itemId: 1, sku: SKU, description: 'SR1', quantity: 2, unitPrice: 200, discount: 0, vatRate: 0.1, tax: 40, total: 440 }],
    });
    await post(sr.id);

    expect(await balance('1301')).toBe(1250);
    expect(await balance('5101')).toBe(750);

    const t2Count = await testDb.scope.run(T2, async (em) =>
      em.getRepository(InvoiceEntity).count(),
    );
    expect(t2Count).toBe(0);
  });
});
