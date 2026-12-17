import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { EntityManager, MoreThanOrEqual, Repository } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import { DataImportBatchItemEntity } from '../entities/data-import-batch-item.entity';
import { DataImportBatchEntity } from '../entities/data-import-batch.entity';

/** Canonical SHA-256 hash of a column-to-field import mapping. */
export function hashImportMapping(
  mapping?: Record<string, string | null | undefined>,
): string {
  const entries = Object.entries(mapping ?? {})
    .filter(([, field]) => typeof field === 'string' && field.trim() !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/** Canonical SHA-256 hash of selected package tables + mappings for idempotency scoping. */
export function hashPackageSelections(
  selections: Array<{
    name: string;
    entity: string;
    mapping?: Record<string, string | null>;
    moneyToRial?: number;
  }>,
): string {
  const canonical = selections
    .map((s) => ({
      n: s.name,
      e: s.entity,
      m: Object.entries(s.mapping ?? {})
        .filter(([, v]) => v !== null && v !== '')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      u: s.moneyToRial ?? 1,
    }))
    .sort((a, b) =>
      a.n < b.n
        ? -1
        : a.n > b.n
          ? 1
          : a.e < b.e
            ? -1
            : a.e > b.e
              ? 1
              : 0,
    );
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** ورودی یک ردیف درج‌شده برای ثبت در دسته. */
export interface ImportBatchItemInput {
  ownerId: number | string;
  rowNumber: number;
}

/**
 * لایه Repository دسته‌های ورود داده — تنها نقطه دسترسی به جداول
 * `data_import_batches` و `data_import_batch_items`.
 *
 * همه متدها `tenantId` را به‌عنوان پارامتر اول می‌گیرند و هر کوئری/نوشتن را به
 * همان مستأجر محدود می‌کنند (Rule #3 و #4 - AGENTS.md).
 */
@Injectable()
export class DataImportBatchRepository {
  constructor(
    @InjectRepository(DataImportBatchEntity)
    private readonly batches: Repository<DataImportBatchEntity>,
    @InjectRepository(DataImportBatchItemEntity)
    private readonly items: Repository<DataImportBatchItemEntity>,
    @Optional()
    private readonly scope?: TenantScope,
  ) {}

  private get tenantScope(): TenantScope | undefined {
    if (this.scope) {
      return this.scope;
    }
    const ds = this.batches?.manager?.connection ?? this.items?.manager?.connection;
    if (typeof (ds as { transaction?: unknown } | undefined)?.transaction === 'function') {
      return new TenantScope(ds);
    }
    return undefined;
  }

  /** اجرای یک عملیات درون تراکنش واحد با دامنه مستأجر (برای قفل یکتا و اتمیک بودن دسته). */
  runInTenantTransaction<T>(
    tenantId: string,
    work: (manager: EntityManager | undefined) => Promise<T>,
  ): Promise<T> {
    const scope = this.tenantScope;
    if (scope) {
      return scope.run(tenantId, (manager) => work(manager));
    }
    return work(undefined);
  }

  private withBatches<T>(
    tenantId: string,
    work: (repo: Repository<DataImportBatchEntity>) => Promise<T>,
    manager?: EntityManager,
  ): Promise<T> {
    if (manager) {
      return work(manager.getRepository(DataImportBatchEntity));
    }
    const scope = this.tenantScope;
    if (scope) {
      return scope.run(tenantId, (m) => work(m.getRepository(DataImportBatchEntity)));
    }
    return work(this.batches);
  }

  private withItems<T>(
    tenantId: string,
    work: (repo: Repository<DataImportBatchItemEntity>) => Promise<T>,
    manager?: EntityManager,
  ): Promise<T> {
    if (manager) {
      return work(manager.getRepository(DataImportBatchItemEntity));
    }
    const scope = this.tenantScope;
    if (scope) {
      return scope.run(tenantId, (m) => work(m.getRepository(DataImportBatchItemEntity)));
    }
    return work(this.items);
  }

  /**
   * رزرو اتمیک سرصفحه دسته با قفل ایندکس یکتا `(tenant_id, entity, file_hash, mapping_hash)`.
   * در صورت تلاقی همزمان با دسته فعال، `false` برمی‌گرداند تا ورود تکراری رخ ندهد.
   */
  async tryReserveBatch(
    tenantId: string,
    data: {
      id: string;
      entity: string;
      fileName: string;
      fileHash?: string | null;
      mappingHash?: string | null;
      inserted: number;
    },
    manager?: EntityManager,
  ): Promise<boolean> {
    const mappingHash = data.mappingHash ?? '';
    const execute = async (m: EntityManager): Promise<boolean> => {
      if (data.fileHash) {
        // tenant-scope-ok: executes inside scope.run(tenantId) or caller's TenantScope manager with tenant_id bound
        const rows = (await m.query(
          `INSERT INTO "data_import_batches"
             ("id", "tenant_id", "entity", "file_name", "file_hash", "mapping_hash", "inserted", "undone", "created_at")
           VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8)
           ON CONFLICT ("tenant_id", "entity", "file_hash", COALESCE("mapping_hash", ''))
           WHERE "file_hash" IS NOT NULL AND "undone" = false
           DO NOTHING
           RETURNING "id"`,
          [
            data.id,
            tenantId,
            data.entity,
            data.fileName,
            data.fileHash,
            mappingHash,
            data.inserted,
            new Date(),
          ],
        )) as Array<{ id: string }>;
        return rows.length > 0;
      }
      const repo = m.getRepository(DataImportBatchEntity);
      await repo.save(
        repo.create({
          id: data.id,
          tenantId,
          entity: data.entity,
          fileName: data.fileName,
          fileHash: null,
          mappingHash,
          inserted: data.inserted,
          undone: false,
          createdAt: new Date(),
        }),
      );
      return true;
    };
    if (manager) {
      return execute(manager);
    }
    const scope = this.tenantScope;
    if (scope) {
      return scope.run(tenantId, execute);
    }
    await this.createBatch(tenantId, data);
    return true;
  }

  /** ایجاد سرصفحه یک دسته ورود. */
  async createBatch(
    tenantId: string,
    data: {
      id: string;
      entity: string;
      fileName: string;
      fileHash?: string | null;
      mappingHash?: string | null;
      inserted: number;
    },
    manager?: EntityManager,
  ): Promise<void> {
    await this.withBatches(
      tenantId,
      async (repo) => {
        const entity = repo.create({
          id: data.id,
          tenantId,
          entity: data.entity,
          fileName: data.fileName,
          fileHash: data.fileHash ?? null,
          mappingHash: data.mappingHash ?? '',
          inserted: data.inserted,
          undone: false,
          createdAt: new Date(),
        });
        await repo.save(entity);
      },
      manager,
    );
  }

  /** ثبت ردیف‌های یک دسته (نگاشت به شناسه ردیف‌های ماژول مالک). */
  async addItems(
    tenantId: string,
    batchId: string,
    entityKey: string,
    rows: ImportBatchItemInput[],
    manager?: EntityManager,
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    await this.withItems(
      tenantId,
      async (repo) => {
        const entities = rows.map((row) =>
          repo.create({
            tenantId,
            batchId,
            entity: entityKey,
            ownerId: String(row.ownerId),
            rowNumber: row.rowNumber,
            createdAt: new Date(),
          }),
        );
        await repo.save(entities, { chunk: 1000 }); // stay under the bind-parameter limit
      },
      manager,
    );
  }

  /** خواندن یک دسته در محدوده همان مستأجر. */
  async findBatch(
    tenantId: string,
    batchId: string,
  ): Promise<DataImportBatchEntity | null> {
    return this.withBatches(tenantId, (repo) =>
      repo.findOne({ where: { id: batchId, tenantId } }),
    );
  }

  /** جستجوی دستهٔ فعال بر اساس (مستأجر، موجودیت، هش فایل، هش نگاشت) برای ورود تکرارناپذیر. */
  async findByFileHash(
    tenantId: string,
    fileHash: string,
    entity: string,
    mappingHash: string = '',
    manager?: EntityManager,
    includePending = false,
  ): Promise<DataImportBatchEntity | null> {
    return this.withBatches(
      tenantId,
      (repo) => {
        let qb = repo
          .createQueryBuilder('b')
          .where('b.tenant_id = :tenantId', { tenantId })
          .andWhere('b.entity = :entity', { entity })
          .andWhere('b.file_hash = :fileHash', { fileHash })
          .andWhere(
            `(COALESCE(b.mapping_hash, '') = :mappingHash OR b.mapping_hash IS NULL)`,
            {
              mappingHash: mappingHash ?? '',
            },
          )
          .andWhere('b.undone = false');
        if (!includePending) {
          qb = qb.andWhere('b.inserted > 0');
        }
        return qb.getOne();
      },
      manager,
    );
  }

  /** فهرست آخرین دسته‌های ورود یک مستأجر. */
  async listBatches(
    tenantId: string,
    limit = 20,
  ): Promise<DataImportBatchEntity[]> {
    return this.withBatches(tenantId, (repo) =>
      repo.find({
        where: { tenantId },
        order: { createdAt: 'DESC' },
        take: limit,
      }),
    );
  }

  /** ردیف‌های یک دسته در محدوده همان مستأجر. */
  async findItems(
    tenantId: string,
    batchId: string,
    manager?: EntityManager,
  ): Promise<DataImportBatchItemEntity[]> {
    return this.withItems(tenantId, (repo) => repo.find({ where: { tenantId, batchId } }), manager);
  }

  /** شمارش دسته‌های ورود ایجادشده یک مستأجر از یک زمان مشخص تا کنون. */
  async countCreatedSince(tenantId: string, since: Date): Promise<number> {
    return this.withBatches(tenantId, (repo) =>
      repo.count({
        where: { tenantId, createdAt: MoreThanOrEqual(since) },
      }),
    );
  }

  /** به‌روزرسانی تعداد ردیف‌های درج‌شدهٔ یک دسته (دستهٔ package از ابتدا ساخته می‌شود). */
  async setInserted(
    tenantId: string,
    batchId: string,
    inserted: number,
    manager?: EntityManager,
  ): Promise<void> {
    await this.withBatches(
      tenantId,
      async (repo) => {
        await repo.update({ id: batchId, tenantId }, { inserted });
      },
      manager,
    );
  }

  /** حذف سرصفحهٔ یک دستهٔ خالی (commit بدون هیچ ردیف درج‌شده). */
  async removeBatch(
    tenantId: string,
    batchId: string,
    manager?: EntityManager,
  ): Promise<void> {
    await this.withBatches(
      tenantId,
      async (repo) => {
        await repo.delete({ id: batchId, tenantId });
      },
      manager,
    );
  }

  /** علامت‌گذاری دسته به‌عنوان بازگردانی‌شده. */
  async markUndone(tenantId: string, batchId: string): Promise<void> {
    await this.withBatches(tenantId, async (repo) => {
      await repo.update({ id: batchId, tenantId }, { undone: true });
    });
  }

  /** ثبت بازگردانی کامل دسته به‌همراه زمان و کاربر عامل درون همان تراکنش. */
  async markRolledBack(
    tenantId: string,
    batchId: string,
    actorUserId: string | null,
    rolledBackAt: Date,
    manager?: EntityManager,
  ): Promise<void> {
    await this.withBatches(
      tenantId,
      async (repo) => {
        await repo.update(
          { id: batchId, tenantId },
          {
            undone: true,
            rolledBackAt,
            rollbackActorId: actorUserId,
          },
        );
      },
      manager,
    );
  }

  /** حذف ردیف‌های یک دسته پس از undo. */
  async removeItems(
    tenantId: string,
    batchId: string,
    manager?: EntityManager,
  ): Promise<void> {
    await this.withItems(
      tenantId,
      async (repo) => {
        await repo.delete({ tenantId, batchId });
      },
      manager,
    );
  }

  /**
   * برچسب‌گذاری ردیف‌های درج‌شده با `migration_batch_id` در جداول ماژول مالک
   * تا بازگردانی ۲۴ ساعته بتواند بدون وابستگی به نام فایل تمام ردیف‌های مهاجرت را ردیابی کند.
   */
  async stampMigrationBatch(
    tenantId: string,
    batchId: string,
    entityKey: string,
    ownerIds: Array<number | string>,
    manager?: EntityManager,
  ): Promise<void> {
    if (ownerIds.length === 0) {
      return;
    }
    const execute = async (m: EntityManager): Promise<void> => {
      const numericIds = Array.from(
        new Set(
          ownerIds
            .map((id) => (typeof id === 'number' ? id : Number.parseInt(String(id), 10)))
            .filter((id) => Number.isInteger(id) && id > 0),
        ),
      );
      const stringIds = Array.from(
        new Set(ownerIds.map((id) => String(id).trim()).filter(Boolean)),
      );

      switch (entityKey) {
        case 'accounting-accounts':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "fin_chart_of_accounts" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'accounting-opening-balances':
        case 'accounting-journal-lines':
          // Stamped at INSERT time inside AccountingRepository.persistJournalEntry to respect
          // the immutable posted-voucher trigger and ledger-write-paths static guard.
          break;
        case 'parties':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "erp_parties" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'inventory-items':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "erp_stock_items" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "inventory_fifo_batches" b
                 SET "migration_batch_id" = $1,
                     "migration_initial_qty" = COALESCE(b."migration_initial_qty", b."quantity_remaining")
               FROM "erp_stock_items" s
               WHERE b."tenant_id" = $2
                 AND s."tenant_id" = $2
                 AND s."id" = ANY($3::int[])
                 AND b."sku" = s."sku"
                 AND b."migration_batch_id" IS NULL`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'inventory-fifo-batches':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "inventory_fifo_batches"
                 SET "migration_batch_id" = $1,
                     "migration_initial_qty" = COALESCE("migration_initial_qty", "quantity_remaining")
               WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'inventory-stock-documents':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "erp_stock_documents" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'cheques':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "fin_cheques" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'sales-invoices':
          if (stringIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "invoices" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::uuid[])`,
              [batchId, tenantId, stringIds],
            );
          }
          break;
        case 'crm-leads':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "crm_leads" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'crm-activities':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "crm_activities" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'hr-employees':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "hr_employees" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        case 'bank-statement':
          if (numericIds.length > 0) {
            // tenant-scope-ok: runs inside TenantScope.run/caller transaction manager with tenant_id bound
            await m.query(
              `UPDATE "fin_bank_statement_lines" SET "migration_batch_id" = $1 WHERE "tenant_id" = $2 AND "id" = ANY($3::int[])`,
              [batchId, tenantId, numericIds],
            );
          }
          break;
        default:
          // Non-stamped entity keys have no migration_batch_id column.
          break;
      }
    };

    if (manager) {
      await execute(manager);
      return;
    }
    const scope = this.tenantScope;
    if (scope) {
      await scope.run(tenantId, execute);
    }
  }
}
