/**
 * #1650: Real PostgreSQL integration spec (NOSUPERUSER NOBYPASSRLS) for atomic
 * 24-hour import batch rollback with `migration_batch_id`:
 * - Package commit stamps `migration_batch_id` & `migration_initial_qty` on imported rows.
 * - Rollback within 24 h restores ledger minor units and stock FIFO layers identically,
 *   marks the batch undone, records an immutable audit-chain entry, and allows re-import.
 * - Cross-tenant isolation under FORCE RLS (Tenant B gets NotFoundException).
 * - 409 Conflict refusals: >24 h elapsed (injected clock), dependent posting / FIFO
 *   consumption, and locked period.
 * - Sepidar cutover persistence (`sepidar/persist`) stamps `migration_batch_id` and rolls back.
 */
import 'reflect-metadata';
import * as crypto from 'crypto';
import { strToU8, zipSync } from 'fflate';
import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  createTestDatabase,
  describePg,
  TEST_T1,
  TEST_T2,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import { AuditRepository } from '../access/repositories/audit.repository';
import { AuditService } from '../access/services/audit.service';
import { ChartOfAccountEntity } from '../accounting/entities/chart-of-account.entity';
import { AccountType } from '../accounting/enums/accounting.enum';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { ChequesRepository } from '../cheques/repositories/cheques.repository';
import { CurrencyService } from '../currency/services/currency.service';
import { FifoBatchEntity } from '../inventory/entities/fifo-batch.entity';
import { StockItemEntity } from '../inventory/entities/stock-item.entity';
import { WarehouseEntity } from '../inventory/entities/warehouse.entity';
import { InventoryRepository } from '../inventory/repositories/inventory.repository';
import { InventoryService } from '../inventory/services/inventory.service';
import { PartiesRepository } from '../parties/repositories/parties.repository';
import { PartiesService } from '../parties/services/parties.service';
import { DataImportBatchItemEntity } from './entities/data-import-batch-item.entity';
import { DataImportBatchEntity } from './entities/data-import-batch.entity';
import { SepidarChequesFifoAdapter } from './migration/bak/sepidar-cheques-fifo.adapter';
import { SepidarMappingAdapter } from './migration/bak/sepidar-mapping.adapter';
import { AccountingAccountsRegistry } from './registry/accounting-accounts.registry';
import { AccountingJournalLinesRegistry } from './registry/accounting-journal-lines.registry';
import { AccountingOpeningBalancesRegistry } from './registry/accounting-opening-balances.registry';
import { EntityRegistryService } from './registry/entity-registry.service';
import { InventoryItemsRegistry } from './registry/inventory-items.registry';
import { PartiesRegistry } from './registry/parties.registry';
import { DataImportBatchRepository } from './repositories/data-import-batch.repository';
import { DailyImportQuotaService } from './services/daily-import-quota.service';
import { ImportBatchRollbackService } from './services/import-batch-rollback.service';
import { PackageAnalysisService } from './services/package-analysis.service';
import { PackageCommitService, PackageCommitTableInput } from './services/package-commit.service';
import { PackageProgressService } from './services/package-progress.service';
import { PackageStoreService } from './services/package-store.service';
import { SepidarPersistenceService } from './services/sepidar-persistence.service';

function buildZipBuffer(sheets: Record<string, Array<Record<string, unknown>>>): Buffer {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, rows] of Object.entries(sheets)) {
    const headers = Object.keys(rows[0] ?? {});
    const lines = [
      headers.join(','),
      ...rows.map((r) => headers.map((h) => String(r[h] ?? '')).join(',')),
    ];
    entries[`${name}.csv`] = strToU8(lines.join('\n'));
  }
  return Buffer.from(zipSync(entries));
}

describePg('ImportBatchRollbackService on PostgreSQL (NOSUPERUSER NOBYPASSRLS)', () => {
  let db: TestDatabaseContext;
  let accounting: AccountingService;
  let inventory: InventoryService;
  let parties: PartiesService;
  let auditService: AuditService;
  let batchRepo: DataImportBatchRepository;
  let store: PackageStoreService;
  let analysis: PackageAnalysisService;
  let commitService: PackageCommitService;
  let rollbackService: ImportBatchRollbackService;
  let sepidarPersistence: SepidarPersistenceService;
  let currentNow: Date;

  beforeAll(async () => {
    db = await createTestDatabase('import_rollback_pg');

    for (const tid of [TEST_T1, TEST_T2]) {
      await db.owner.query(
        `INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
        [tid, `rb-${tid.slice(0, 8)}`],
      );
    }

    const currencyStub = {
      convert: (v: number) => v,
      round: (v: number) => v,
    } as unknown as CurrencyService;

    accounting = new AccountingService(new AccountingRepository(db.scope), currencyStub);
    inventory = new InventoryService(
      new InventoryRepository(
        db.app.getRepository(WarehouseEntity),
        db.app.getRepository(StockItemEntity),
        db.app.getRepository(FifoBatchEntity),
        db.app,
        db.scope,
      ),
    );
    auditService = new AuditService(new AuditRepository(db.scope, db.app));
    parties = new PartiesService(new PartiesRepository(db.scope), auditService);
    batchRepo = new DataImportBatchRepository(
      db.app.getRepository(DataImportBatchEntity),
      db.app.getRepository(DataImportBatchItemEntity),
      db.scope,
    );

    const registry = new EntityRegistryService([
      new AccountingAccountsRegistry(accounting),
      new PartiesRegistry(parties),
      new InventoryItemsRegistry(inventory),
      new AccountingJournalLinesRegistry(accounting),
      new AccountingOpeningBalancesRegistry(accounting),
    ]);

    store = new PackageStoreService();
    analysis = new PackageAnalysisService(store, registry);
    const progress = new PackageProgressService();
    commitService = new PackageCommitService(
      store,
      analysis,
      registry,
      progress,
      batchRepo,
    );
    currentNow = new Date();
    rollbackService = new ImportBatchRollbackService(
      db.scope,
      batchRepo,
      accounting,
      auditService,
      () => currentNow,
    );
    sepidarPersistence = new SepidarPersistenceService(
      new SepidarMappingAdapter(),
      new SepidarChequesFifoAdapter(),
      db.scope,
      new ChequesRepository(db.scope),
      accounting,
      batchRepo,
    );

    // Seed baseline chart of accounts and fiscal year for TEST_T1
    await db.scope.run(TEST_T1, async (m) => {
      const repo = m.getRepository(ChartOfAccountEntity);
      for (const acc of [
        { code: '1110', name: 'Cash', accountType: AccountType.ASSET },
        { code: '1301', name: 'Inventory', accountType: AccountType.ASSET },
        { code: '3110', name: 'Capital', accountType: AccountType.EQUITY },
      ]) {
        await repo.save(
          repo.create({
            tenantId: TEST_T1,
            code: acc.code,
            name: acc.name,
            accountType: acc.accountType,
            currency: 'IRR',
            balance: '0.00',
          }),
        );
      }
    });
    await db.owner.query(
      `INSERT INTO "fin_fiscal_years" ("tenant_id", "name", "start_date", "end_date", "status")
       VALUES ($1, '1405', '2026-03-21', '2027-03-20', 'OPEN'),
              ($2, '1405', '2026-03-21', '2027-03-20', 'OPEN')`,
      [TEST_T1, TEST_T2],
    );
    await inventory.createWarehouse(TEST_T1, { name: 'Main WH', locationCode: 'WH-1' });
  }, 60_000);

  const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  afterAll(async () => {
    await db.cleanup();
  });

  async function commitTestPackage(
    tenantId: string,
    fileName: string,
    sheets: Record<string, Array<Record<string, unknown>>>,
    tables: PackageCommitTableInput[],
  ): Promise<string> {
    const buffer = buildZipBuffer(sheets);
    const state = await store.createPackage(
      tenantId,
      {
        originalname: fileName.replace(/\.xlsx$/i, '.zip'),
        mimetype: 'application/zip',
        buffer,
      },
      5 * 1024 * 1024,
    );
    await analysis.analyze(tenantId, state.packageId);
    const batchId = crypto.randomUUID();
    const res = await commitService.commit(tenantId, state.packageId, tables, batchId);
    return res.batchId;
  }

  async function ledgerMinorMap(tenantId: string): Promise<Record<string, string>> {
    const rows = await db.scope.run(tenantId, (m) =>
      m.query(
        `SELECT a."code",
                (COALESCE(SUM(ROUND(l."debit" * 100)::bigint), 0)
                 - COALESCE(SUM(ROUND(l."credit" * 100)::bigint), 0))::text AS net_minor
           FROM "fin_chart_of_accounts" a
           LEFT JOIN "fin_journal_entry_lines" l
             ON l."account_id" = a."id" AND l."tenant_id" = a."tenant_id"
           WHERE a."tenant_id" = $1
           GROUP BY a."code"
           ORDER BY a."code"`,
        [tenantId],
      ),
    );
    return Object.fromEntries(rows.map((r: { code: string; net_minor: string }) => [r.code, r.net_minor]));
  }

  it('rolls back a committed package within 24h, restores minor-unit ledger + FIFO layers, logs audit, isolates tenants, and permits re-import', async () => {
    currentNow = new Date();
    const preLedger = await ledgerMinorMap(TEST_T1);
    const preFifo = await db.scope.run(TEST_T1, (m) =>
      m.query(`SELECT "id", "sku", "quantity_remaining" FROM "inventory_fifo_batches" WHERE "tenant_id" = $1`, [TEST_T1]),
    );

    const sheets = {
      items: [
        { sku: 'RB-SKU-1', name: 'Widget Alpha', quantity: 5, unitCost: 200000 },
      ],
      journals: [
        { voucherNo: 'JV-RB-1', lineNo: 1, date: '2026-06-15', accountCode: '1301', debitRial: 1000000, creditRial: 0, description: 'Open inv' },
        { voucherNo: 'JV-RB-1', lineNo: 2, date: '2026-06-15', accountCode: '3110', debitRial: 0, creditRial: 1000000, description: 'Open cap' },
      ],
    };
    const tables: PackageCommitTableInput[] = [
      { name: 'items', entity: 'inventory-items', mapping: { sku: 'sku', name: 'name', quantity: 'quantity', unitCost: 'unitCost' } },
      { name: 'journals', entity: 'accounting-journal-lines', mapping: { voucherNo: 'voucherNo', lineNo: 'lineNo', date: 'date', accountCode: 'accountCode', debitRial: 'debitRial', creditRial: 'creditRial', description: 'description' } },
    ];

    const batchId = await commitTestPackage(TEST_T1, 'rb-happy.xlsx', sheets, tables);

    // Verify migration_batch_id & migration_initial_qty were stamped
    const stampedItems = await db.scope.run(TEST_T1, (m) =>
      m.query(`SELECT "id", "migration_batch_id" FROM "erp_stock_items" WHERE "tenant_id" = $1 AND "sku" = 'RB-SKU-1'`, [TEST_T1]),
    );
    expect(stampedItems).toHaveLength(1);
    expect(stampedItems[0].migration_batch_id).toBe(batchId);

    const stampedFifo = await db.scope.run(TEST_T1, (m) =>
      m.query(
        `SELECT "migration_batch_id", "migration_initial_qty" FROM "inventory_fifo_batches" WHERE "tenant_id" = $1 AND "sku" = 'RB-SKU-1'`,
        [TEST_T1],
      ),
    );
    expect(stampedFifo).toHaveLength(1);
    expect(stampedFifo[0].migration_batch_id).toBe(batchId);
    expect(Number(stampedFifo[0].migration_initial_qty)).toBe(5);

    // Cross-tenant isolation: Tenant B cannot see or roll back Tenant A's batch
    await expect(
      rollbackService.rollbackBatch(TEST_T2, batchId, { actorUserId: 'attacker-t2' }),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Happy-path rollback within 24h
    const result = await rollbackService.rollbackBatch(TEST_T1, batchId, {
      actorUserId: ACTOR_ID,
    });
    expect(result.batchId).toBe(batchId);
    expect(result.reversedVouchers).toBe(1);
    expect(result.deletedRows).toBeGreaterThanOrEqual(2); // stock item + FIFO batch

    // Ledger minor units and FIFO layers match pre-import state identically
    expect(await ledgerMinorMap(TEST_T1)).toEqual(preLedger);
    const postFifo = await db.scope.run(TEST_T1, (m) =>
      m.query(`SELECT "id", "sku", "quantity_remaining" FROM "inventory_fifo_batches" WHERE "tenant_id" = $1`, [TEST_T1]),
    );
    expect(postFifo).toEqual(preFifo);
    const postItems = await db.scope.run(TEST_T1, (m) =>
      m.query(`SELECT "id" FROM "erp_stock_items" WHERE "tenant_id" = $1 AND "sku" = 'RB-SKU-1'`, [TEST_T1]),
    );
    expect(postItems).toHaveLength(0);

    // Audit chain recorded the rollback
    const chain = await auditService.verify(TEST_T1);
    expect(chain.ok).toBe(true);
    const logs = await auditService.list(TEST_T1, { limit: 10, action: 'data_import.batch.rollback' });
    expect(logs.some((l) => l.resourceId === batchId && l.actorUserId === ACTOR_ID)).toBe(true);

    // Replay on rolled-back batch refuses with 409
    await expect(
      rollbackService.rollbackBatch(TEST_T1, batchId, { actorUserId: ACTOR_ID }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Second import of the exact same package works!
    const secondBatchId = await commitTestPackage(TEST_T1, 'rb-happy.xlsx', sheets, tables);
    expect(secondBatchId).not.toBe(batchId);

    // Clean up second batch so subsequent tests start cleanly
    await rollbackService.rollbackBatch(TEST_T1, secondBatchId, { actorUserId: ACTOR_ID });
  });

  it('refuses rollback (409) after 24 h window (clock injected)', async () => {
    currentNow = new Date();
    const batchId = await commitTestPackage(
      TEST_T1,
      'rb-24h.xlsx',
      {
        journals: [
          { voucherNo: 'JV-24H-1', lineNo: 1, date: '2026-06-16', accountCode: '1110', debitRial: 50000, creditRial: 0 },
          { voucherNo: 'JV-24H-1', lineNo: 2, date: '2026-06-16', accountCode: '3110', debitRial: 0, creditRial: 50000 },
        ],
      },
      [
        { name: 'journals', entity: 'accounting-journal-lines', mapping: { voucherNo: 'voucherNo', lineNo: 'lineNo', date: 'date', accountCode: 'accountCode', debitRial: 'debitRial', creditRial: 'creditRial' } },
      ],
    );

    const batch = await batchRepo.findBatch(TEST_T1, batchId);
    expect(batch).not.toBeNull();
    // Advance injected clock past 24 hours
    currentNow = new Date(new Date(batch!.createdAt).getTime() + 24 * 60 * 60 * 1000 + 5_000);

    await expect(
      rollbackService.rollbackBatch(TEST_T1, batchId, { actorUserId: ACTOR_ID }),
    ).rejects.toBeInstanceOf(ConflictException);

    // State untouched
    expect((await batchRepo.findBatch(TEST_T1, batchId))?.undone).toBe(false);
    currentNow = new Date();
  });

  it('refuses rollback (409) after dependent FIFO consumption or subsequent posting', async () => {
    currentNow = new Date();
    const batchId = await commitTestPackage(
      TEST_T1,
      'rb-dep.xlsx',
      {
        items: [{ sku: 'RB-DEP-1', name: 'Dep Item', quantity: 10, unitCost: 10000 }],
      },
      [{ name: 'items', entity: 'inventory-items', mapping: { sku: 'sku', name: 'name', quantity: 'quantity', unitCost: 'unitCost' } }],
    );

    // Consume 2 units from the imported FIFO layer
    await inventory.issueStock(TEST_T1, { sku: 'RB-DEP-1', quantity: 2 });

    await expect(
      rollbackService.rollbackBatch(TEST_T1, batchId, { actorUserId: ACTOR_ID }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Item & remaining FIFO layer remain intact
    const items = await db.scope.run(TEST_T1, (m) =>
      m.query(`SELECT "quantity" FROM "erp_stock_items" WHERE "tenant_id" = $1 AND "sku" = 'RB-DEP-1'`, [TEST_T1]),
    );
    expect(Number(items[0].quantity)).toBe(8);
  });

  it('refuses rollback (409) when the period covering imported entries is locked, and succeeds after unlock', async () => {
    currentNow = new Date();
    const batchId = await commitTestPackage(
      TEST_T1,
      'rb-lock.xlsx',
      {
        journals: [
          { voucherNo: 'JV-LOCK-1', lineNo: 1, date: '2026-07-10', accountCode: '1110', debitRial: 75000, creditRial: 0 },
          { voucherNo: 'JV-LOCK-1', lineNo: 2, date: '2026-07-10', accountCode: '3110', debitRial: 0, creditRial: 75000 },
        ],
      },
      [
        { name: 'journals', entity: 'accounting-journal-lines', mapping: { voucherNo: 'voucherNo', lineNo: 'lineNo', date: 'date', accountCode: 'accountCode', debitRial: 'debitRial', creditRial: 'creditRial' } },
      ],
    );

    const lock = await accounting.lockPeriod(TEST_T1, 'admin-1', {
      periodStart: '2026-07-01',
      periodEnd: '2026-07-31',
      reason: 'Month close',
    });

    await expect(
      rollbackService.rollbackBatch(TEST_T1, batchId, { actorUserId: ACTOR_ID }),
    ).rejects.toBeInstanceOf(ConflictException);

    await accounting.unlockPeriod(TEST_T1, 'admin-1', lock.id, { reason: 'Reopen for rollback' });

    const rolled = await rollbackService.rollbackBatch(TEST_T1, batchId, { actorUserId: ACTOR_ID });
    expect(rolled.reversedVouchers).toBe(1);
  });

  it('stamps migration_batch_id on Sepidar cutover persistence and rolls it back atomically', async () => {
    currentNow = new Date();
    const cert = await sepidarPersistence.persistSepidarData(TEST_T2, {
      useSynthetic: true,
      openingDate: '2026-04-01',
    });
    expect(cert.migrationBatchId).toBeTruthy();

    const rolled = await rollbackService.rollbackBatch(TEST_T2, cert.migrationBatchId!, {
      actorUserId: ACTOR_ID,
    });
    expect(rolled.reversedVouchers).toBe(1);
    expect(rolled.deletedRows).toBeGreaterThan(0);
  });
});
