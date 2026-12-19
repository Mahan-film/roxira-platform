/**
 * S12 Seasonal VAT (R45 + Art. 169 ttms off-system export) on real PostgreSQL
 * under the `roxira_app` (NOSUPERUSER NOBYPASSRLS) role.
 */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Currency } from '../currency/enums/currency.enum';
import { CaptureDocumentEntity } from '../invoice_capture/entities/capture.entities';
import { InvoiceEntity } from '../invoicing/entities/invoice.entity';
import { InvoiceJurisdiction } from '../invoicing/enums/invoice-jurisdiction.enum';
import { EInvoiceType, InvoiceDirection, InvoiceSubject } from '../invoicing/enums/invoice-kind.enum';
import { InvoiceStatus } from '../invoicing/enums/invoice-status.enum';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import { SeasonalReportRepository } from './reports/seasonal-report.repository';
import { SeasonalReportService } from './reports/seasonal-report.service';
import { vatReturnTable } from './reports/vat-return-export';
import { VatReturnRepository } from './reports/vat-return.repository';
import { VatReturnService } from './reports/vat-return.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

describePg('Seasonal VAT R45 & Art. 169 on PostgreSQL (roxira_app)', () => {
  let testDb: TestDatabaseContext;
  let seasonal: SeasonalReportService;
  let vatReturns: VatReturnService;

  beforeAll(async () => {
    testDb = await createTestDatabase('seasonal_vat_r45', {
      entities: [InvoiceEntity, CaptureDocumentEntity],
    });
    const ds = testDb.app;
    const scope = testDb.scope;
    const repo = new SeasonalReportRepository(
      ds.getRepository(InvoiceEntity),
      ds.getRepository(CaptureDocumentEntity),
      scope,
    );
    seasonal = new SeasonalReportService(repo);
    vatReturns = new VatReturnService(seasonal, new VatReturnRepository(scope));

    await testDb.scope.run(TENANT_A, async (m: EntityManager) => {
      const invRepo = m.getRepository(InvoiceEntity);
      const capRepo = m.getRepository(CaptureDocumentEntity);

      await invRepo.save([
        invRepo.create({
          tenantId: TENANT_A,
          taxInvoiceNumber: 'E-1405-1',
          direction: InvoiceDirection.SALE,
          jurisdiction: InvoiceJurisdiction.IR,
          einvoiceType: EInvoiceType.WITH_BUYER,
          subject: InvoiceSubject.ORIGINAL,
          status: InvoiceStatus.ISSUED,
          currency: Currency.IRR,
          fxRate: '1',
          sellerInfo: { name: 'Own Seller', nationalId: '0000000000' },
          buyerInfo: { name: 'Buyer A', nationalId: '1111111111' },
          items: [
            {
              description: 'Service',
              quantity: 1,
              unitPrice: 1000,
              discount: 0,
              vatRate: 0.1,
              tax: 100,
              total: 1100,
            },
          ],
          totalAmount: 1000,
          totalDiscount: 0,
          totalTax: 100,
          finalPayable: 1100,
          issuedAt: new Date('2026-04-15T10:00:00Z'),
        }),
        invRepo.create({
          tenantId: TENANT_A,
          taxInvoiceNumber: 'R-1405-2',
          direction: InvoiceDirection.SALE,
          jurisdiction: InvoiceJurisdiction.IR,
          einvoiceType: EInvoiceType.RETAIL,
          subject: InvoiceSubject.ORIGINAL,
          status: InvoiceStatus.ISSUED,
          currency: Currency.IRR,
          fxRate: '1',
          sellerInfo: { name: 'Own Seller', nationalId: '0000000000' },
          buyerInfo: { name: '=HYPERLINK("http://bad")', nationalId: '2222222222' },
          items: [
            {
              description: 'Retail',
              quantity: 1,
              unitPrice: 500,
              discount: 0,
              vatRate: 0.1,
              tax: 50,
              total: 550,
            },
          ],
          totalAmount: 500,
          totalDiscount: 0,
          totalTax: 50,
          finalPayable: 550,
          issuedAt: new Date('2026-04-16T10:00:00Z'),
        }),
        invRepo.create({
          tenantId: TENANT_A,
          taxInvoiceNumber: 'P-1405-1',
          direction: InvoiceDirection.PURCHASE,
          jurisdiction: InvoiceJurisdiction.IR,
          einvoiceType: EInvoiceType.WITH_BUYER,
          subject: InvoiceSubject.ORIGINAL,
          status: InvoiceStatus.ISSUED,
          currency: Currency.IRR,
          fxRate: '1',
          buyerInfo: { name: 'Own Buyer', nationalId: '0000000000' },
          sellerInfo: { name: 'Supplier E-Inv', nationalId: '3333333333' },
          items: [
            {
              description: 'Goods',
              quantity: 1,
              unitPrice: 2000,
              discount: 0,
              vatRate: 0.1,
              tax: 200,
              total: 2200,
            },
          ],
          totalAmount: 2000,
          totalDiscount: 0,
          totalTax: 200,
          finalPayable: 2200,
          issuedAt: new Date('2026-04-20T10:00:00Z'),
        }),
      ]);

      await capRepo.save(
        capRepo.create({
          tenantId: TENANT_A,
          status: 'posted',
          sourceKind: 'image',
          sourceSha256: 'a'.repeat(64),
          createdBy: TENANT_A,
          extracted: {
            draft: {
              kind: 'purchase',
              invoiceNumber: 'CAP-999',
              date: '2026-04-21',
              sellerName: '@PettyVendor',
              sellerTaxId: '4444444444',
              currency: 'IRR',
              fxRate: '1',
              items: [{ total: '300.00' }],
              tax: '30.00',
            },
          },
          edited: null,
        }),
      );
    });

    await testDb.scope.run(TENANT_B, async (m: EntityManager) => {
      const invRepo = m.getRepository(InvoiceEntity);
      await invRepo.save(
        invRepo.create({
          tenantId: TENANT_B,
          taxInvoiceNumber: 'B-ONLY-1',
          direction: InvoiceDirection.SALE,
          jurisdiction: InvoiceJurisdiction.IR,
          einvoiceType: EInvoiceType.RETAIL,
          subject: InvoiceSubject.ORIGINAL,
          status: InvoiceStatus.ISSUED,
          currency: Currency.IRR,
          fxRate: '1',
          sellerInfo: { name: 'Tenant B Seller', nationalId: '8888888888' },
          buyerInfo: { name: 'Tenant B Buyer', nationalId: '9999999999' },
          items: [
            {
              description: 'Other',
              quantity: 1,
              unitPrice: 900,
              discount: 0,
              vatRate: 0.1,
              tax: 90,
              total: 990,
            },
          ],
          totalAmount: 900,
          totalDiscount: 0,
          totalTax: 90,
          finalPayable: 990,
          issuedAt: new Date('2026-04-17T10:00:00Z'),
        }),
      );
    });
  }, 60_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('enforces R45 ban on e-invoice manual purchase-decrease while allowing pre-cutover off-system adjustment', async () => {
    await expect(
      vatReturns.vatReturn(TENANT_A, 1405, 1, {
        baseAmount: '100',
        vatAmount: '10',
        kind: 'einvoice',
      }),
    ).rejects.toThrow(BadRequestException);

    const allowed = await vatReturns.vatReturn(TENANT_A, 1405, 1, {
      baseAmount: '100',
      vatAmount: '10',
      kind: 'pre_cutover_off_system',
      hasTaxId: false,
      documentDate: '2026-03-10',
      cutoverDate: '2026-03-21',
    });
    // Seeded purchase invoice P-1405-1 (base 2000, VAT 200) + capture CAP-999 (base 300, VAT 30)
    // minus R45 pre-cutover off-system adjustment (base 100, VAT 10) => base 2200, VAT 220.
    expect(allowed.input.vat).toBe(220);
    expect(allowed.input.taxableBase).toBe(2200);
    expect(allowed.manualPurchaseDecrease).toEqual({
      applied: true,
      kind: 'pre_cutover_off_system',
      base: 100,
      vat: 10,
    });
    const table = vatReturnTable(allowed);
    expect(table.rows.some((r) => String(r.cells[0]).includes('R45'))).toBe(true);
  });

  it('retains Art. 169 (ttms) off-system CSV exports with formula neutralisation and tenant isolation', async () => {
    const txCsv = await seasonal.transactionsCsv(TENANT_A, 1405, 1, 'off_system');
    expect(txCsv).toContain('R-1405-2');
    expect(txCsv).toContain("'=HYPERLINK");
    expect(txCsv).not.toContain('E-1405-1');
    expect(txCsv).not.toContain('B-ONLY-1');

    const purCsv = await seasonal.purchasesCsv(TENANT_A, 1405, 1, 'off_system');
    expect(purCsv).toContain('CAP-999');
    expect(purCsv).toContain("'@PettyVendor");
    expect(purCsv).not.toContain('P-1405-1');
  });
});
