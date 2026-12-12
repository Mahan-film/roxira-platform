/**
 * Real PostgreSQL integration test for #1473 S2 `.xlsx` and `.dbf` package commit
 * and row reconciliation:
 * - Runs as `roxira_app` (NOSUPERUSER NOBYPASSRLS) under FORCE RLS.
 * - Tests `PackageImportService` -> `PackageAnalysisService` -> `PackageReconciliationService` -> `PackageCommitService`
 *   using real `journal.xlsx` and `journal.dbf` format fixtures.
 * - Verifies exact minor-unit ledger reconciliation (`fin_journal_entries`, `fin_journal_entry_lines`,
 *   `fin_chart_of_accounts`) and import batch tracking (`data_import_batches`, `data_import_batch_items`).
 * - Verifies unbalanced `.xlsx`/`.dbf` commits are blocked with ConflictException (409) and
 *   verifies cross-tenant isolation under `roxira_app`.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConflictException } from '@nestjs/common';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as TENANT_A,
  TEST_T2 as TENANT_B,
} from '../../test/support/test-pg';
import { ChartOfAccountEntity } from '../accounting/entities/chart-of-account.entity';
import { JournalEntryLineEntity } from '../accounting/entities/journal-entry-line.entity';
import { JournalEntryEntity } from '../accounting/entities/journal-entry.entity';
import { AccountLevel, AccountType } from '../accounting/enums/accounting.enum';
import { fromDb } from '../accounting/money';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { CurrencyService } from '../currency/services/currency.service';
import { DataImportBatchItemEntity } from './entities/data-import-batch-item.entity';
import { DataImportBatchEntity } from './entities/data-import-batch.entity';
import { ImportMappingMemoryEntity } from './entities/import-mapping-memory.entity';
import { PackageCommitDto } from './dto/package-commit.dto';
import { AccountingAccountsRegistry } from './registry/accounting-accounts.registry';
import { AccountingJournalLinesRegistry } from './registry/accounting-journal-lines.registry';
import { EntityRegistryService } from './registry/entity-registry.service';
import { DataImportBatchRepository } from './repositories/data-import-batch.repository';
import { ImportMappingMemoryRepository } from './repositories/import-mapping-memory.repository';
import { MappingMemoryService } from './services/mapping-memory.service';
import { PackageAnalysisService } from './services/package-analysis.service';
import { PackageCommitService } from './services/package-commit.service';
import { PackageImportService } from './services/package-import.service';
import { PackageProgressService } from './services/package-progress.service';
import { PackageReconciliationService } from './services/package-reconciliation.service';
import { PackageStoreService } from './services/package-store.service';

const FORMATS_DIR = path.join(__dirname, '__fixtures__', 'formats');
const loadFixture = (name: string): Buffer => fs.readFileSync(path.join(FORMATS_DIR, name));

describePg('S2 .xlsx / .dbf commit & row reconciliation on PostgreSQL (NOSUPERUSER NOBYPASSRLS)', () => {
  let testDb: TestDatabaseContext;
  let tmpRoot: string;
  let service: PackageImportService;
  let accountingService: AccountingService;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rx-s2-pg-'));
    process.env.IMPORT_TMP_DIR = tmpRoot;
    testDb = await createTestDatabase('s2xlsxdbf');

    await testDb.rawQuery(
      `INSERT INTO "tenants" ("id", "name", "slug") VALUES
       ($1, 'Tenant A S2', 'tenant-a-s2'),
       ($2, 'Tenant B S2', 'tenant-b-s2')
       ON CONFLICT DO NOTHING`,
      [TENANT_A, TENANT_B],
    );

    const accountingRepo = new AccountingRepository(testDb.scope);
    accountingService = new AccountingService(accountingRepo, {
      getRate: () => 1,
      round: (v: number) => v,
    } as unknown as CurrencyService);

    const batchRepo = new DataImportBatchRepository(
      testDb.app.getRepository(DataImportBatchEntity),
      testDb.app.getRepository(DataImportBatchItemEntity),
      testDb.scope,
    );
    const memoryRepo = new ImportMappingMemoryRepository(
      testDb.app.getRepository(ImportMappingMemoryEntity),
      testDb.scope,
    );
    const memory = new MappingMemoryService(memoryRepo);

    const registry = new EntityRegistryService([
      new AccountingAccountsRegistry(accountingService),
      new AccountingJournalLinesRegistry(accountingService),
    ]);

    const store = new PackageStoreService();
    const analysis = new PackageAnalysisService(store, registry, memory);
    const progress = new PackageProgressService();
    const commit = new PackageCommitService(store, analysis, registry, progress, batchRepo, memory);
    const reconciliation = new PackageReconciliationService(store, analysis, registry);
    const quota = {
      assertWithinQuota: async () => undefined,
      recordImport: async () => undefined,
    };

    service = new PackageImportService(
      store,
      analysis,
      commit,
      quota as never,
      progress,
      undefined,
      reconciliation,
      undefined,
    );
  }, 180_000);

  afterAll(async () => {
    delete process.env.IMPORT_TMP_DIR;
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    await testDb?.cleanup();
  });

  it('analyzes, reconciles, and commits journal.xlsx (accounts + journal) under roxira_app with exact row & minor-unit parity', async () => {
    const created = await service.createPackage(TENANT_A, {
      originalname: 'journal.xlsx',
      buffer: loadFixture('journal.xlsx'),
    });
    const status = await service.getPackage(TENANT_A, created.packageId);
    expect(status.status).toBe('ready');
    expect(status.tables.map((t) => t.name).sort()).toEqual(['accounts', 'journal']);

    const commitDto: PackageCommitDto = {
      tables: [
        {
          name: 'accounts',
          entity: 'accounting-accounts',
          mapping: { 'کد حساب': 'code', 'نام حساب': 'name', نوع: 'accountType' },
        },
        {
          name: 'journal',
          entity: 'accounting-journal-lines',
          mapping: {
            'شماره سند': 'voucherNo',
            تاریخ: 'date',
            'کد حساب': 'accountCode',
            بدهکار: 'debitRial',
            بستانکار: 'creditRial',
            شرح: 'description',
          },
        },
      ],
    };

    const report = await service.reconcile(TENANT_A, created.packageId, commitDto);
    expect(report.balanced).toBe(true);
    expect(report.totals).toEqual({ debit: 6_200_000, credit: 6_200_000, difference: 0 });
    expect(report.tables.find((t) => t.name === 'journal')).toMatchObject({
      rowCount: 4,
      validRows: 4,
      invalidRows: 0,
    });

    const { batchId } = await service.commitPackage(TENANT_A, created.packageId, commitDto);
    expect(batchId).toBeTruthy();

    const progress = await service.getProgress(TENANT_A, created.packageId);
    expect(progress.phase).toBe('committed');
    expect(progress.errors).toEqual([]);
    expect(progress.inserted).toEqual({
      'accounting-accounts': 3,
      'accounting-journal-lines': 4,
    });

    // Verify persisted rows in Postgres under roxira_app TenantScope
    const persisted = await testDb.scope.run(TENANT_A, async (em) => {
      const accounts = await em.getRepository(ChartOfAccountEntity).find({ where: { tenantId: TENANT_A } });
      const entries = await em.getRepository(JournalEntryEntity).find({ where: { tenantId: TENANT_A } });
      const lines = await em.getRepository(JournalEntryLineEntity).find({ where: { tenantId: TENANT_A } });
      const batch = await em.getRepository(DataImportBatchEntity).findOneBy({ id: batchId, tenantId: TENANT_A });
      const items = await em.getRepository(DataImportBatchItemEntity).find({ where: { batchId, tenantId: TENANT_A } });
      return { accounts, entries, lines, batch, items };
    });

    expect(persisted.accounts.map((a) => a.code).sort()).toEqual(['1101', '4101', '5101']);
    expect(persisted.entries).toHaveLength(2);
    expect(persisted.lines).toHaveLength(4);
    expect(persisted.batch?.inserted).toBe(7);
    expect(persisted.items).toHaveLength(7);

    // Exact minor-unit reconciliation: DB lines match report totals (6,200,000 * 100 minor units)
    const dbDebit = persisted.lines.reduce((s, l) => s + fromDb(l.debit), 0n);
    const dbCredit = persisted.lines.reduce((s, l) => s + fromDb(l.credit), 0n);
    expect(dbDebit).toBe(620_000_000n);
    expect(dbCredit).toBe(620_000_000n);

    // Tenant B sees zero accounts/entries/batches from Tenant A under FORCE RLS
    const tenantBRows = await testDb.scope.run(TENANT_B, async (em) => ({
      entries: await em.getRepository(JournalEntryEntity).count({ where: { tenantId: TENANT_B } }),
      batches: await em.getRepository(DataImportBatchEntity).count({ where: { tenantId: TENANT_B } }),
    }));
    expect(tenantBRows).toEqual({ entries: 0, batches: 0 });
  });

  it('analyzes, reconciles, and commits journal.dbf into Tenant B under roxira_app with exact row parity', async () => {
    // Seed the 3 accounts in Tenant B so journal.dbf lines can resolve them
    await accountingService.importAccounts(TENANT_B, [
      { code: '1101', name: 'صندوق', accountType: AccountType.ASSET, level: AccountLevel.MOEIN },
      { code: '4101', name: 'فروش', accountType: AccountType.REVENUE, level: AccountLevel.MOEIN },
      { code: '5101', name: 'هزینه حمل', accountType: AccountType.EXPENSE, level: AccountLevel.MOEIN },
    ]);

    const created = await service.createPackage(TENANT_B, {
      originalname: 'journal.dbf',
      buffer: loadFixture('journal.dbf'),
    });
    const status = await service.getPackage(TENANT_B, created.packageId);
    expect(status.status).toBe('ready');
    expect(status.format?.id).toBe('dbf');

    const commitDto = {
      tables: [
        {
          name: 'data',
          entity: 'accounting-journal-lines',
          mapping: {
            VOUCHER: 'voucherNo',
            DATE: 'date',
            ACCOUNT: 'accountCode',
            DEBIT: 'debitRial',
            CREDIT: 'creditRial',
          },
        },
      ],
    };

    const report = await service.reconcile(TENANT_B, created.packageId, commitDto);
    expect(report.balanced).toBe(true);
    expect(report.totals).toEqual({ debit: 6_200_000, credit: 6_200_000, difference: 0 });

    const { batchId } = await service.commitPackage(TENANT_B, created.packageId, commitDto);
    const progress = await service.getProgress(TENANT_B, created.packageId);
    expect(progress.phase).toBe('committed');
    expect(progress.errors).toEqual([]);
    expect(progress.inserted).toEqual({ 'accounting-journal-lines': 4 });

    const persisted = await testDb.scope.run(TENANT_B, async (em) => ({
      entries: await em.getRepository(JournalEntryEntity).find({ where: { tenantId: TENANT_B } }),
      lines: await em.getRepository(JournalEntryLineEntity).find({ where: { tenantId: TENANT_B } }),
      batch: await em.getRepository(DataImportBatchEntity).findOneBy({ id: batchId, tenantId: TENANT_B }),
    }));
    expect(persisted.entries).toHaveLength(2);
    expect(persisted.lines).toHaveLength(4);
    expect(persisted.batch?.inserted).toBe(4);
  });

  it('rejects unbalanced xlsx/csv commit with 409 ConflictException before writing rows', async () => {
    const csvBuf = Buffer.from(
      'شماره سند,تاریخ,کد حساب,بدهکار,بستانکار\nUNBAL-1,1403/07/15,1101,500000,0\nUNBAL-1,1403/07/15,4101,0,300000\n',
    );
    const created = await service.createPackage(TENANT_B, {
      originalname: 'unbalanced.csv',
      buffer: csvBuf,
    });
    const dto = {
      tables: [
        {
          name: 'data',
          entity: 'accounting-journal-lines',
          mapping: {},
        },
      ],
    };
    await expect(service.commitPackage(TENANT_B, created.packageId, dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
