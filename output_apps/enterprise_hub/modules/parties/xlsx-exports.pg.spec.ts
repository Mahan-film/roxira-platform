/**
 * Real PostgreSQL integration test for XLSX exports of parties, stock items, and stock documents (E-01):
 * - Runs as NOSUPERUSER NOBYPASSRLS (`roxira_app`).
 * - Verifies `=`, `+`, `-`, `@` formula-injection neutralisation in exported XLSX sheet1.xml.
 * - Verifies tenant isolation so Tenant B records never leak into Tenant A exports.
 */
import 'reflect-metadata';
import { unzipSync, strFromU8 } from 'fflate';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as TENANT_A,
  TEST_T2 as TENANT_B,
} from '../../test/support/test-pg';
import { FifoBatchEntity } from '../inventory/entities/fifo-batch.entity';
import { StockItemEntity } from '../inventory/entities/stock-item.entity';
import { WarehouseEntity } from '../inventory/entities/warehouse.entity';
import { InventoryController } from '../inventory/controllers/inventory.controller';
import { StockDocumentsController } from '../inventory/controllers/stock-documents.controller';
import { InventoryRepository } from '../inventory/repositories/inventory.repository';
import { StockDocumentsRepository } from '../inventory/repositories/stock-documents.repository';
import { InventoryService } from '../inventory/services/inventory.service';
import { StockDocumentsService } from '../inventory/services/stock-documents.service';
import { PartiesController } from './controllers/parties.controller';
import { PartyRole } from './enums/party-role.enum';
import { PartiesRepository } from './repositories/parties.repository';
import { PartiesService } from './services/parties.service';

function readSheet1Xml(buffer: Buffer): string {
  const entries = unzipSync(new Uint8Array(buffer));
  const sheet = entries['xl/worksheets/sheet1.xml'];
  if (!sheet) throw new Error('Missing xl/worksheets/sheet1.xml in exported XLSX');
  return strFromU8(sheet);
}

function mockResponse() {
  const headers: Record<string, string> = {};
  return {
    headers,
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
  };
}

function mockReq(tenantId: string) {
  return { user: { sub: 'user-1', tenantId } } as any;
}

describePg('XLSX exports with formula neutralisation on PostgreSQL (NOSUPERUSER NOBYPASSRLS)', () => {
  let testDb: TestDatabaseContext;
  let partiesService: PartiesService;
  let partiesController: PartiesController;
  let inventoryService: InventoryService;
  let inventoryController: InventoryController;
  let stockDocsService: StockDocumentsService;
  let stockDocsController: StockDocumentsController;

  beforeAll(async () => {
    testDb = await createTestDatabase('e01xlsx');

    await testDb.rawQuery(
      `INSERT INTO "tenants" ("id", "name", "slug") VALUES
       ($1, 'Tenant A', 'tenant-a-e01'),
       ($2, 'Tenant B', 'tenant-b-e01')
       ON CONFLICT DO NOTHING`,
      [TENANT_A, TENANT_B],
    );

    const partiesRepo = new PartiesRepository(testDb.scope);
    partiesService = new PartiesService(partiesRepo);
    partiesController = new PartiesController(partiesService);

    const inventoryRepo = new InventoryRepository(
      testDb.app.getRepository(WarehouseEntity),
      testDb.app.getRepository(StockItemEntity),
      testDb.app.getRepository(FifoBatchEntity),
      testDb.app,
      testDb.scope,
    );
    inventoryService = new InventoryService(inventoryRepo);
    inventoryController = new InventoryController(inventoryService);

    const stockDocsRepo = new StockDocumentsRepository(testDb.app, testDb.scope);
    stockDocsService = new StockDocumentsService(stockDocsRepo, inventoryService);
    stockDocsController = new StockDocumentsController(stockDocsService);
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('exports parties, stock items, and stock documents as XLSX with = + - @ neutralised and tenant-isolated', async () => {
    await partiesService.create(TENANT_A, {
      code: 'P-A1',
      name: '=CMD("calc")',
      role: PartyRole.CUSTOMER,
    });
    await partiesService.create(TENANT_B, {
      code: 'P-B1',
      name: 'Secret Tenant B Party',
      role: PartyRole.CUSTOMER,
    });

    const whA = await inventoryService.createWarehouse(TENANT_A, { name: 'انبار الف', locationCode: 'WH-A' });
    const whB = await inventoryService.createWarehouse(TENANT_B, { name: 'انبار ب', locationCode: 'WH-B' });

    const itemA = await inventoryService.createStockItem(TENANT_A, {
      sku: 'SKU-A1',
      barcode: '6260000000001',
      name: '+SUM(A1:A2)',
    });
    const itemB = await inventoryService.createStockItem(TENANT_B, {
      sku: 'SKU-B1',
      barcode: '6260000000002',
      name: 'Secret Tenant B Item',
    });

    await stockDocsService.createReceipt(TENANT_A, 'user-1', {
      toWarehouseId: whA.id,
      docDate: '2026-05-01',
      reference: '@HYPERLINK("https://evil.test")',
      note: '-1+1',
      lines: [{ sku: itemA.sku, quantity: 2, unitCost: 1000 }],
    });
    await stockDocsService.createReceipt(TENANT_B, 'user-2', {
      toWarehouseId: whB.id,
      docDate: '2026-05-01',
      reference: 'SECRET-DOC-B',
      lines: [{ sku: itemB.sku, quantity: 1, unitCost: 500 }],
    });

    const partiesRes = mockResponse();
    const partiesFile = await partiesController.exportXlsx(mockReq(TENANT_A), {} as any, partiesRes as any);
    const partiesXml = readSheet1Xml(partiesFile.getStream().read() as Buffer);
    expect(partiesRes.headers['Content-Disposition']).toContain('parties.xlsx');
    expect(partiesXml).toContain("'=CMD(&quot;calc&quot;)");
    expect(partiesXml).not.toContain('Secret Tenant B Party');

    const itemsRes = mockResponse();
    const itemsFile = await inventoryController.exportStockItemsXlsx(mockReq(TENANT_A), {} as any, itemsRes as any);
    const itemsXml = readSheet1Xml(itemsFile.getStream().read() as Buffer);
    expect(itemsRes.headers['Content-Disposition']).toContain('stock-items.xlsx');
    expect(itemsXml).toContain("'+SUM(A1:A2)");
    expect(itemsXml).not.toContain('Secret Tenant B Item');

    const docsRes = mockResponse();
    const docsFile = await stockDocsController.exportXlsx(mockReq(TENANT_A), { page: 1, limit: 20 } as any, docsRes as any);
    const docsXml = readSheet1Xml(docsFile.getStream().read() as Buffer);
    expect(docsRes.headers['Content-Disposition']).toContain('stock-documents.xlsx');
    expect(docsXml).toContain("'@HYPERLINK(&quot;https://evil.test&quot;)");
    expect(docsXml).toContain("'-1+1");
    expect(docsXml).not.toContain('SECRET-DOC-B');
  });
});
