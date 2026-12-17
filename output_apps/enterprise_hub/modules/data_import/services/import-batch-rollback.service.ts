import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Request } from 'express';
import { EntityManager } from 'typeorm';
import { AuditService } from '../../access/services/audit.service';
import { TenantScope } from '../../access/services/tenant-scope';
import { AccountingService } from '../../accounting/services/accounting.service';
import { ImportBatchRollbackResponseDto } from '../dto/batch-response.dto';
import { DataImportBatchRepository } from '../repositories/data-import-batch.repository';

export const IMPORT_ROLLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;
export const IMPORT_ROLLBACK_CLOCK = Symbol('IMPORT_ROLLBACK_CLOCK');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INT_ID_BATCH_TABLES = [
  'fin_chart_of_accounts',
  'fin_journal_entries',
  'erp_parties',
  'erp_stock_items',
  'inventory_fifo_batches',
  'erp_stock_documents',
  'fin_cheques',
  'crm_leads',
  'crm_activities',
  'hr_employees',
  'fin_bank_statement_lines',
] as const;
type IntIdBatchTable = (typeof INT_ID_BATCH_TABLES)[number];
const INT_ID_BATCH_TABLE_SET = new Set<string>(INT_ID_BATCH_TABLES);

const UUID_ID_BATCH_TABLES = ['invoices'] as const;
type UuidIdBatchTable = (typeof UUID_ID_BATCH_TABLES)[number];
const UUID_ID_BATCH_TABLE_SET = new Set<string>(UUID_ID_BATCH_TABLES);

function assertWhitelistedTable<T extends string>(table: T, allowed: Set<string>): T {
  if (!allowed.has(table)) {
    throw new Error(`Disallowed batch rollback table identifier: ${table}`);
  }
  return table;
}

export interface RollbackBatchOptions {
  actorUserId?: string | null;
  now?: Date;
  request?: Pick<Request, 'ip' | 'headers'>;
}

interface BatchHeaderRow {
  id: string;
  entity: string;
  undone: boolean;
  created_at: Date | string;
}

/**
 * Atomic 24-hour rollback service for migration / package import batches (#1650).
 *
 * Executes inside one `TenantScope` transaction:
 * 1. Locks the batch row (`FOR UPDATE`) and enforces existence + single rollback.
 * 2. Refuses with 409 (`ConflictException`) once the 24 h window has elapsed (clock injectable).
 * 3. Refuses with 409 if any period/fiscal year covering imported entries or invoices is locked/closed.
 * 4. Refuses with 409 if any later document, FIFO consumption, reversal, or child record references batch rows.
 * 5. Otherwise reverses ledger entries (preserving immutability triggers), deletes batch-tagged rows in reverse
 *    dependency order, restores FIFO/stock state, releases the idempotency slot (`undone = true`), and logs an audit entry.
 */
@Injectable()
export class ImportBatchRollbackService {
  constructor(
    private readonly scope: TenantScope,
    private readonly batchRepository: DataImportBatchRepository,
    private readonly accountingService: AccountingService,
    @Optional() private readonly auditService?: AuditService,
    @Optional()
    @Inject(IMPORT_ROLLBACK_CLOCK)
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async rollbackBatch(
    tenantId: string,
    batchId: string,
    options: RollbackBatchOptions = {},
  ): Promise<ImportBatchRollbackResponseDto> {
    const now = options.now ?? this.clock();

    return this.scope.run(tenantId, async (manager: EntityManager) => {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($2)
      const batchRows = (await manager.query(
        `SELECT "id", "entity", "undone", "created_at"
           FROM "data_import_batches"
           WHERE "id" = $1 AND "tenant_id" = $2
           FOR UPDATE`,
        [batchId, tenantId],
      )) as BatchHeaderRow[];

      const batch = batchRows[0];
      if (!batch) {
        throw new NotFoundException('دسته ورود یافت نشد.');
      }
      if (batch.undone) {
        throw new ConflictException('این دسته پیش‌تر بازگردانی شده است.');
      }

      const createdAt = new Date(batch.created_at);
      if (now.getTime() - createdAt.getTime() > IMPORT_ROLLBACK_WINDOW_MS) {
        throw new ConflictException(
          'مهلت ۲۴ ساعته بازگردانی این دسته مهاجرت به پایان رسیده است.',
        );
      }

      const ids = await this.collectBatchEntityIds(tenantId, batchId, manager);

      await this.assertNoLockedPeriodOrClosedYear(tenantId, ids, manager);
      await this.assertNoDependentReferences(tenantId, batchId, ids, manager);

      let reversedVouchers = 0;
      if (ids.journalEntryIds.length > 0) {
        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const entries = (await manager.query(
          `SELECT "id", "date", "status"
             FROM "fin_journal_entries"
             WHERE "tenant_id" = $1 AND "id" = ANY($2::int[])
             ORDER BY "id" DESC`,
          [tenantId, ids.journalEntryIds],
        )) as Array<{ id: number; date: Date | string; status: string }>;

        for (const entry of entries) {
          if (entry.status === 'POSTED') {
            await this.accountingService.reverseTypedEntry(
              tenantId,
              entry.id,
              {
                date: new Date(entry.date).toISOString(),
                reason: `import batch rollback (${batchId})`,
              },
              manager,
            );
            reversedVouchers += 1;
          } else {
            await this.accountingService.deleteUnpostedEntry(tenantId, entry.id, manager);
          }
        }
      }

      const deletedRows = await this.deleteBatchRowsInReverseOrder(
        tenantId,
        batchId,
        ids,
        manager,
      );

      await this.batchRepository.markRolledBack(
        tenantId,
        batchId,
        options.actorUserId ?? null,
        now,
        manager,
      );

      if (this.auditService) {
        const auditActorId =
          options.actorUserId && UUID_RE.test(options.actorUserId)
            ? options.actorUserId
            : null;
        await this.auditService.record(
          {
            tenantId,
            actorUserId: auditActorId,
            action: 'data_import.batch.rollback',
            resourceType: 'data_import_batch',
            resourceId: batchId,
            metadata: {
              entity: batch.entity,
              reversedVouchers,
              deletedRows,
              rolledBackAt: now.toISOString(),
            },
            request: options.request,
          },
          manager,
        );
      }

      return {
        batchId,
        reversedVouchers,
        deletedRows,
        rolledBackAt: now,
      };
    });
  }

  private async collectBatchEntityIds(
    tenantId: string,
    batchId: string,
    manager: EntityManager,
  ): Promise<{
    accountIds: number[];
    journalEntryIds: number[];
    partyIds: number[];
    stockItemIds: number[];
    fifoBatchIds: number[];
    stockDocumentIds: number[];
    chequeIds: number[];
    invoiceIds: string[];
    leadIds: number[];
    activityIds: number[];
    employeeIds: number[];
    bankLineIds: number[];
  }> {
    const items = await this.batchRepository.findItems(tenantId, batchId, manager);

    const numSet = new Map<string, Set<number>>();
    const strSet = new Map<string, Set<string>>();
    for (const item of items) {
      if (item.entity === 'sales-invoices') {
        const set = strSet.get(item.entity) ?? new Set<string>();
        set.add(String(item.ownerId));
        strSet.set(item.entity, set);
      } else {
        const parsed = Number.parseInt(String(item.ownerId), 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          const set = numSet.get(item.entity) ?? new Set<number>();
          set.add(parsed);
          numSet.set(item.entity, set);
        }
      }
    }

    const queryIntIds = async (table: IntIdBatchTable, seed?: Set<number>): Promise<number[]> => {
      const safeTable = assertWhitelistedTable(table, INT_ID_BATCH_TABLE_SET);
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with whitelisted table and tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT "id" FROM "${safeTable}" WHERE "tenant_id" = $1 AND "migration_batch_id" = $2`,
        [tenantId, batchId],
      )) as Array<{ id: number }>;
      const merged = new Set<number>(seed ?? []);
      for (const r of rows) {
        merged.add(Number(r.id));
      }
      return Array.from(merged);
    };

    const queryUuidIds = async (table: UuidIdBatchTable, seed?: Set<string>): Promise<string[]> => {
      const safeTable = assertWhitelistedTable(table, UUID_ID_BATCH_TABLE_SET);
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with whitelisted table and tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT "id" FROM "${safeTable}" WHERE "tenant_id" = $1 AND "migration_batch_id" = $2`,
        [tenantId, batchId],
      )) as Array<{ id: string }>;
      const merged = new Set<string>(seed ?? []);
      for (const r of rows) {
        merged.add(String(r.id));
      }
      return Array.from(merged);
    };

    const entrySeed = new Set<number>([
      ...(numSet.get('accounting-opening-balances') ?? []),
      ...(numSet.get('accounting-journal-lines') ?? []),
    ]);

    return {
      accountIds: await queryIntIds('fin_chart_of_accounts', numSet.get('accounting-accounts')),
      journalEntryIds: await queryIntIds('fin_journal_entries', entrySeed),
      partyIds: await queryIntIds('erp_parties', numSet.get('parties')),
      stockItemIds: await queryIntIds('erp_stock_items', numSet.get('inventory-items')),
      fifoBatchIds: await queryIntIds('inventory_fifo_batches', numSet.get('inventory-fifo-batches')),
      stockDocumentIds: await queryIntIds('erp_stock_documents', numSet.get('inventory-stock-documents')),
      chequeIds: await queryIntIds('fin_cheques', numSet.get('cheques')),
      invoiceIds: await queryUuidIds('invoices', strSet.get('sales-invoices')),
      leadIds: await queryIntIds('crm_leads', numSet.get('crm-leads')),
      activityIds: await queryIntIds('crm_activities', numSet.get('crm-activities')),
      employeeIds: await queryIntIds('hr_employees', numSet.get('hr-employees')),
      bankLineIds: await queryIntIds('fin_bank_statement_lines', numSet.get('bank-statement')),
    };
  }

  private async assertNoLockedPeriodOrClosedYear(
    tenantId: string,
    ids: {
      journalEntryIds: number[];
      invoiceIds: string[];
      chequeIds: number[];
      stockDocumentIds: number[];
    },
    manager: EntityManager,
  ): Promise<void> {
    const dates = new Set<string>();

    if (ids.journalEntryIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT DISTINCT TO_CHAR("date"::date, 'YYYY-MM-DD') AS d
           FROM "fin_journal_entries"
           WHERE "tenant_id" = $1 AND "id" = ANY($2::int[])`,
        [tenantId, ids.journalEntryIds],
      )) as Array<{ d: string }>;
      for (const r of rows) if (r.d) dates.add(r.d);
    }

    if (ids.invoiceIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT DISTINCT TO_CHAR(COALESCE("issued_at", "createdAt")::date, 'YYYY-MM-DD') AS d
           FROM "invoices"
           WHERE "tenant_id" = $1 AND "id" = ANY($2::uuid[])`,
        [tenantId, ids.invoiceIds],
      )) as Array<{ d: string }>;
      for (const r of rows) if (r.d) dates.add(r.d);
    }

    if (ids.chequeIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT DISTINCT TO_CHAR("due_date"::date, 'YYYY-MM-DD') AS d
           FROM "fin_cheques"
           WHERE "tenant_id" = $1 AND "id" = ANY($2::int[]) AND "due_date" IS NOT NULL`,
        [tenantId, ids.chequeIds],
      )) as Array<{ d: string }>;
      for (const r of rows) if (r.d) dates.add(r.d);
    }

    if (ids.stockDocumentIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const rows = (await manager.query(
        `SELECT DISTINCT TO_CHAR("doc_date"::date, 'YYYY-MM-DD') AS d
           FROM "erp_stock_documents"
           WHERE "tenant_id" = $1 AND "id" = ANY($2::int[]) AND "doc_date" IS NOT NULL`,
        [tenantId, ids.stockDocumentIds],
      )) as Array<{ d: string }>;
      for (const r of rows) if (r.d) dates.add(r.d);
    }

    for (const d of dates) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const locks = (await manager.query(
        `SELECT "id", "period_start", "period_end"
           FROM "fin_period_locks"
           WHERE "tenant_id" = $1
             AND "period_start" <= $2::date
             AND "period_end" >= $2::date
             AND "unlocked_at" IS NULL
           LIMIT 1`,
        [tenantId, d],
      )) as Array<{ id: number; period_start: string; period_end: string }>;
      if (locks.length > 0) {
        throw new ConflictException(
          `بازگردانی دسته به‌دلیل قفل بودن دوره مالی (${locks[0].period_start} تا ${locks[0].period_end}) مجاز نیست.`,
        );
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const closedYears = (await manager.query(
        `SELECT "name", "status"
           FROM "fin_fiscal_years"
           WHERE "tenant_id" = $1
             AND "start_date" <= $2::date
             AND "end_date" >= $2::date
             AND "status" <> 'OPEN'
           LIMIT 1`,
        [tenantId, d],
      )) as Array<{ name: string; status: string }>;
      if (closedYears.length > 0) {
        throw new ConflictException(
          `بازگردانی دسته به‌دلیل بسته بودن سال مالی (${closedYears[0].name}) مجاز نیست.`,
        );
      }
    }
  }

  private async assertNoDependentReferences(
    tenantId: string,
    batchId: string,
    ids: {
      accountIds: number[];
      journalEntryIds: number[];
      partyIds: number[];
      stockItemIds: number[];
      fifoBatchIds: number[];
      stockDocumentIds: number[];
      chequeIds: number[];
      invoiceIds: string[];
      leadIds: number[];
    },
    manager: EntityManager,
  ): Promise<void> {
    // 1. Journal entries: external reversal, stock doc / cheque event ref, or subsequent posting on touched accounts.
    if (ids.journalEntryIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const reversed = (await manager.query(
        `SELECT "id" FROM "fin_journal_entries"
           WHERE "tenant_id" = $1 AND "reverses_entry_id" = ANY($2::int[])
           LIMIT 1`,
        [tenantId, ids.journalEntryIds],
      )) as Array<{ id: number }>;
      if (reversed.length > 0) {
        throw new ConflictException('سندهای این دسته پیش‌تر عطف/معکوس شده‌اند و قابل بازگردانی نیستند.');
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const stockRef = (await manager.query(
        `SELECT "id" FROM "erp_stock_documents"
           WHERE "tenant_id" = $1
             AND "journal_entry_id" = ANY($2::int[])
             AND "migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.journalEntryIds, batchId],
      )) as Array<{ id: number }>;
      if (stockRef.length > 0) {
        throw new ConflictException('سندهای این دسته به اسناد انبار بعدی ارجاع دارند.');
      }

      const maxEntryId = Math.max(...ids.journalEntryIds);
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const touchedAccounts = (await manager.query(
        `SELECT DISTINCT "account_id"
           FROM "fin_journal_entry_lines"
           WHERE "tenant_id" = $1 AND "journal_entry_id" = ANY($2::int[])`,
        [tenantId, ids.journalEntryIds],
      )) as Array<{ account_id: number }>;
      const touchedIds = touchedAccounts.map((r) => r.account_id);
      if (touchedIds.length > 0) {
        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const laterPosting = (await manager.query(
          `SELECT e."id"
             FROM "fin_journal_entry_lines" l
             JOIN "fin_journal_entries" e ON e."id" = l."journal_entry_id" AND e."tenant_id" = l."tenant_id"
             WHERE l."tenant_id" = $1
               AND l."account_id" = ANY($2::int[])
               AND e."id" > $3
               AND e."id" <> ALL($4::int[])
               AND e."reverses_entry_id" IS NULL
               AND e."migration_batch_id" IS DISTINCT FROM $5
             LIMIT 1`,
          [tenantId, touchedIds, maxEntryId, ids.journalEntryIds, batchId],
        )) as Array<{ id: number }>;
        if (laterPosting.length > 0) {
          throw new ConflictException(
            'پس از ثبت این دسته، سند حسابداری وابسته‌ای روی حساب‌های آن ثبت شده است.',
          );
        }
      }
    }

    // 2. Accounts imported by this batch: referenced outside batch or having child accounts outside batch.
    if (ids.accountIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const extLines = (await manager.query(
        `SELECT l."id"
           FROM "fin_journal_entry_lines" l
           JOIN "fin_journal_entries" e ON e."id" = l."journal_entry_id" AND e."tenant_id" = l."tenant_id"
           WHERE l."tenant_id" = $1
             AND l."account_id" = ANY($2::int[])
             AND (e."migration_batch_id" IS DISTINCT FROM $3)
             ${ids.journalEntryIds.length > 0 ? 'AND e."id" <> ALL($4::int[])' : ''}
           LIMIT 1`,
        ids.journalEntryIds.length > 0
          ? [tenantId, ids.accountIds, batchId, ids.journalEntryIds]
          : [tenantId, ids.accountIds, batchId],
      )) as Array<{ id: number }>;
      if (extLines.length > 0) {
        throw new ConflictException('حساب‌های این دسته در اسناد بعدی گردش داشته‌اند.');
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const childAcc = (await manager.query(
        `SELECT c."id"
           FROM "fin_chart_of_accounts" c
           JOIN "fin_chart_of_accounts" p ON p."tenant_id" = c."tenant_id" AND p."code" = c."parent_code"
           WHERE c."tenant_id" = $1
             AND p."id" = ANY($2::int[])
             AND c."id" <> ALL($2::int[])
             AND c."migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.accountIds, batchId],
      )) as Array<{ id: number }>;
      if (childAcc.length > 0) {
        throw new ConflictException('زیرحساب‌های جدیدی برای سرفصل‌های این دسته ایجاد شده است.');
      }
    }

    // 3. Parties imported by this batch: referenced by external invoices, cheques, or journal lines.
    if (ids.partyIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const partyCodesRows = (await manager.query(
        `SELECT "code", "name" FROM "erp_parties" WHERE "tenant_id" = $1 AND "id" = ANY($2::int[])`,
        [tenantId, ids.partyIds],
      )) as Array<{ code: string | null; name: string }>;
      const partyCodes = partyCodesRows.map((r) => r.code).filter((c): c is string => Boolean(c));
      if (partyCodes.length > 0) {
        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const extInv = (await manager.query(
          `SELECT "id" FROM "invoices"
             WHERE "tenant_id" = $1
               AND ("buyerInfo"->>'partyCode' = ANY($2::text[]) OR "sellerInfo"->>'partyCode' = ANY($2::text[]))
               AND "migration_batch_id" IS DISTINCT FROM $3
             LIMIT 1`,
          [tenantId, partyCodes, batchId],
        )) as Array<{ id: string }>;
        if (extInv.length > 0) {
          throw new ConflictException('طرف‌حساب‌های این دسته در فاکتورهای بعدی ارجاع شده‌اند.');
        }

        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const extChq = (await manager.query(
          `SELECT "id" FROM "fin_cheques"
             WHERE "tenant_id" = $1
               AND "party_code" = ANY($2::text[])
               AND "migration_batch_id" IS DISTINCT FROM $3
             LIMIT 1`,
          [tenantId, partyCodes, batchId],
        )) as Array<{ id: number }>;
        if (extChq.length > 0) {
          throw new ConflictException('طرف‌حساب‌های این دسته در چک‌های بعدی ارجاع شده‌اند.');
        }

        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const extPartyLines = (await manager.query(
          `SELECT l."id"
             FROM "fin_journal_entry_lines" l
             JOIN "fin_journal_entries" e ON e."id" = l."journal_entry_id" AND e."tenant_id" = l."tenant_id"
             WHERE l."tenant_id" = $1
               AND l."party_code" = ANY($2::text[])
               AND e."migration_batch_id" IS DISTINCT FROM $3
               ${ids.journalEntryIds.length > 0 ? 'AND e."id" <> ALL($4::int[])' : ''}
             LIMIT 1`,
          ids.journalEntryIds.length > 0
            ? [tenantId, partyCodes, batchId, ids.journalEntryIds]
            : [tenantId, partyCodes, batchId],
        )) as Array<{ id: number }>;
        if (extPartyLines.length > 0) {
          throw new ConflictException('طرف‌حساب‌های این دسته در اسناد حسابداری بعدی ارجاع شده‌اند.');
        }
      }
    }

    // 4. Stock items & FIFO layers: consumed FIFO quantity or non-batch stock documents/layers.
    if (ids.fifoBatchIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const consumed = (await manager.query(
        `SELECT "id"
           FROM "inventory_fifo_batches"
           WHERE "tenant_id" = $1
             AND "id" = ANY($2::int[])
             AND "migration_initial_qty" IS NOT NULL
             AND "quantity_remaining" < "migration_initial_qty"
           LIMIT 1`,
        [tenantId, ids.fifoBatchIds],
      )) as Array<{ id: number }>;
      if (consumed.length > 0) {
        throw new ConflictException('لایه FIFO کالای واردشده مصرف شده است و قابل بازگردانی نیست.');
      }
    }

    if (ids.stockItemIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const skuRows = (await manager.query(
        `SELECT "sku" FROM "erp_stock_items" WHERE "tenant_id" = $1 AND "id" = ANY($2::int[])`,
        [tenantId, ids.stockItemIds],
      )) as Array<{ sku: string }>;
      const skus = skuRows.map((r) => r.sku);
      if (skus.length > 0) {
        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const extLayers = (await manager.query(
          `SELECT "id" FROM "inventory_fifo_batches"
             WHERE "tenant_id" = $1
               AND "sku" = ANY($2::text[])
               AND "migration_batch_id" IS DISTINCT FROM $3
             LIMIT 1`,
          [tenantId, skus, batchId],
        )) as Array<{ id: number }>;
        if (extLayers.length > 0) {
          throw new ConflictException('برای کالاهای این دسته لایه FIFO جدیدی ثبت شده است.');
        }

        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
        const extDocLines = (await manager.query(
          `SELECT l."id"
             FROM "erp_stock_document_lines" l
             JOIN "erp_stock_documents" d ON d."id" = l."document_id" AND d."tenant_id" = l."tenant_id"
             WHERE l."tenant_id" = $1
               AND l."sku" = ANY($2::text[])
               AND d."migration_batch_id" IS DISTINCT FROM $3
             LIMIT 1`,
          [tenantId, skus, batchId],
        )) as Array<{ id: number }>;
        if (extDocLines.length > 0) {
          throw new ConflictException('کالاهای این دسته در حواله/رسیدهای انبار بعدی ارجاع شده‌اند.');
        }
      }
    }

    // 5. Invoices imported by this batch: paid, credited, or linked to stock documents.
    if (ids.invoiceIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const mutatedInv = (await manager.query(
        `SELECT "id" FROM "invoices"
           WHERE "tenant_id" = $1
             AND "id" = ANY($2::uuid[])
             AND (
               "paid_at" IS NOT NULL
               OR "reversal_journal_entry_id" IS NOT NULL
               OR ("payments" IS NOT NULL AND jsonb_typeof("payments") = 'array' AND jsonb_array_length("payments") > 0)
               OR "status" IN ('PAID', 'CANCELLED')
             )
           LIMIT 1`,
        [tenantId, ids.invoiceIds],
      )) as Array<{ id: string }>;
      if (mutatedInv.length > 0) {
        throw new ConflictException('برای فاکتورهای این دسته دریافت/پرداخت یا تغییر وضعیت ثبت شده است.');
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const childInv = (await manager.query(
        `SELECT "id" FROM "invoices"
           WHERE "tenant_id" = $1
             AND "related_invoice_id" = ANY($2::uuid[])
             AND "migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.invoiceIds, batchId],
      )) as Array<{ id: string }>;
      if (childInv.length > 0) {
        throw new ConflictException('فاکتورهای این دسته دارای برگه برگشت/ارجاع بعدی هستند.');
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const invStockDocs = (await manager.query(
        `SELECT "id" FROM "erp_stock_documents"
           WHERE "tenant_id" = $1
             AND "source_invoice_id" = ANY($2::uuid[])
             AND "migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.invoiceIds, batchId],
      )) as Array<{ id: number }>;
      if (invStockDocs.length > 0) {
        throw new ConflictException('فاکتورهای این دسته دارای سند انبار بعدی هستند.');
      }
    }

    // 6. Cheques imported by this batch: transitioned after cutover (from_status IS NOT NULL or journal_entry_id IS NOT NULL).
    if (ids.chequeIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const chqMutated = (await manager.query(
        `SELECT "id" FROM "fin_cheque_events"
           WHERE "tenant_id" = $1
             AND "cheque_id" = ANY($2::int[])
             AND ("from_status" IS NOT NULL OR "journal_entry_id" IS NOT NULL)
           LIMIT 1`,
        [tenantId, ids.chequeIds],
      )) as Array<{ id: number }>;
      if (chqMutated.length > 0) {
        throw new ConflictException('برای چک‌های این دسته گردش وضعیت بعدی ثبت شده است.');
      }
    }

    // 7. CRM leads imported by this batch: external CRM activities or invoices.
    if (ids.leadIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const extAct = (await manager.query(
        `SELECT "id" FROM "crm_activities"
           WHERE "tenant_id" = $1
             AND "lead_id" = ANY($2::int[])
             AND "migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.leadIds, batchId],
      )) as Array<{ id: number }>;
      if (extAct.length > 0) {
        throw new ConflictException('برای سرنخ‌های این دسته فعالیت CRM بعدی ثبت شده است.');
      }

      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const extLeadInv = (await manager.query(
        `SELECT "id" FROM "invoices"
           WHERE "tenant_id" = $1
             AND "customer_id" = ANY($2::int[])
             AND "migration_batch_id" IS DISTINCT FROM $3
           LIMIT 1`,
        [tenantId, ids.leadIds, batchId],
      )) as Array<{ id: string }>;
      if (extLeadInv.length > 0) {
        throw new ConflictException('برای مشتریان این دسته فاکتور بعدی ثبت شده است.');
      }
    }
  }

  private async deleteBatchRowsInReverseOrder(
    tenantId: string,
    batchId: string,
    ids: {
      accountIds: number[];
      partyIds: number[];
      stockItemIds: number[];
      fifoBatchIds: number[];
      stockDocumentIds: number[];
      chequeIds: number[];
      invoiceIds: string[];
      leadIds: number[];
      activityIds: number[];
      employeeIds: number[];
      bankLineIds: number[];
    },
    manager: EntityManager,
  ): Promise<number> {
    let deleted = 0;

    const deleteByIntIds = async (table: IntIdBatchTable, idList: number[]): Promise<number> => {
      const safeTable = assertWhitelistedTable(table, INT_ID_BATCH_TABLE_SET);
      if (idList.length > 0) {
        // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with whitelisted table and tenant_id bound ($1)
        const res = (await manager.query(
          `DELETE FROM "${safeTable}"
             WHERE "tenant_id" = $1 AND ("migration_batch_id" = $2 OR "id" = ANY($3::int[]))
             RETURNING "id"`,
          [tenantId, batchId, idList],
        )) as Array<{ id: number }>;
        return res.length;
      }
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with whitelisted table and tenant_id bound ($1)
      const res = (await manager.query(
        `DELETE FROM "${safeTable}" WHERE "tenant_id" = $1 AND "migration_batch_id" = $2 RETURNING "id"`,
        [tenantId, batchId],
      )) as Array<{ id: number }>;
      return res.length;
    };

    deleted += await deleteByIntIds('crm_activities', ids.activityIds);
    deleted += await deleteByIntIds('fin_bank_statement_lines', ids.bankLineIds);

    if (ids.stockDocumentIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      await manager.query(
        `DELETE FROM "erp_stock_document_lines" WHERE "tenant_id" = $1 AND "document_id" = ANY($2::int[])`,
        [tenantId, ids.stockDocumentIds],
      );
    }
    deleted += await deleteByIntIds('erp_stock_documents', ids.stockDocumentIds);

    // Delete batch FIFO layers, remove batch-created stock items, then decrement surviving parent stock items.
    // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
    const batchFifoRows = (await manager.query(
      `DELETE FROM "inventory_fifo_batches"
         WHERE "tenant_id" = $1 AND ("migration_batch_id" = $2 ${ids.fifoBatchIds.length > 0 ? 'OR "id" = ANY($3::int[])' : ''})
         RETURNING "id", "sku", "quantity_remaining"::numeric AS quantity_remaining`,
      ids.fifoBatchIds.length > 0 ? [tenantId, batchId, ids.fifoBatchIds] : [tenantId, batchId],
    )) as Array<{ id: number; sku: string; quantity_remaining: string }>;
    deleted += batchFifoRows.length;

    const deletedFifoBySku = new Map<string, number>();
    for (const row of batchFifoRows) {
      const q = Number(row.quantity_remaining);
      if (Number.isFinite(q) && q > 0) {
        deletedFifoBySku.set(row.sku, (deletedFifoBySku.get(row.sku) ?? 0) + q);
      }
    }

    deleted += await deleteByIntIds('erp_stock_items', ids.stockItemIds);

    for (const [sku, q] of deletedFifoBySku) {
      // assumes quantity == sum of FIFO layers; manual adjustments not supported in rollback
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      await manager.query(
        `UPDATE "erp_stock_items"
           SET "quantity" = GREATEST(0, "quantity" - $3)
           WHERE "tenant_id" = $1 AND "sku" = $2`,
        [tenantId, sku, q],
      );
    }

    if (ids.chequeIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      await manager.query(
        `DELETE FROM "fin_cheque_events" WHERE "tenant_id" = $1 AND "cheque_id" = ANY($2::int[])`,
        [tenantId, ids.chequeIds],
      );
    }
    deleted += await deleteByIntIds('fin_cheques', ids.chequeIds);

    if (ids.invoiceIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const invRows = (await manager.query(
        `DELETE FROM "invoices"
           WHERE "tenant_id" = $1 AND ("migration_batch_id" = $2 OR "id" = ANY($3::uuid[]))
           RETURNING "id"`,
        [tenantId, batchId, ids.invoiceIds],
      )) as Array<{ id: string }>;
      deleted += invRows.length;
    } else {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const invRows = (await manager.query(
        `DELETE FROM "invoices" WHERE "tenant_id" = $1 AND "migration_batch_id" = $2 RETURNING "id"`,
        [tenantId, batchId],
      )) as Array<{ id: string }>;
      deleted += invRows.length;
    }

    deleted += await deleteByIntIds('hr_employees', ids.employeeIds);
    deleted += await deleteByIntIds('crm_leads', ids.leadIds);
    deleted += await deleteByIntIds('erp_parties', ids.partyIds);

    // Accounts that were referenced by reversed (immutable) journal lines cannot be physically
    // deleted because of FK_fin_journal_entry_lines_account; delete unreferenced batch accounts
    // while leaving reversed-voucher accounts at zero balance.
    if (ids.accountIds.length > 0) {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const accRes = (await manager.query(
        `DELETE FROM "fin_chart_of_accounts" a
           WHERE a."tenant_id" = $1
             AND (a."migration_batch_id" = $2 OR a."id" = ANY($3::int[]))
             AND NOT EXISTS (
               SELECT 1 FROM "fin_journal_entry_lines" l
               WHERE l."tenant_id" = $1 AND l."account_id" = a."id"
             )
           RETURNING a."id"`,
        [tenantId, batchId, ids.accountIds],
      )) as Array<{ id: number }>;
      deleted += accRes.length;
    } else {
      // tenant-scope-ok: runs inside this.scope.run(tenantId, ...) with tenant_id bound ($1)
      const accRes = (await manager.query(
        `DELETE FROM "fin_chart_of_accounts" a
           WHERE a."tenant_id" = $1
             AND a."migration_batch_id" = $2
             AND NOT EXISTS (
               SELECT 1 FROM "fin_journal_entry_lines" l
               WHERE l."tenant_id" = $1 AND l."account_id" = a."id"
             )
           RETURNING a."id"`,
        [tenantId, batchId],
      )) as Array<{ id: number }>;
      deleted += accRes.length;
    }

    return deleted;
  }
}
