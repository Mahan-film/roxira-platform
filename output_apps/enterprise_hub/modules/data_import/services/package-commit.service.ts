import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import {
  PACKAGE_ENTITY_ORDER,
  PACKAGE_MAX_ERRORS,
} from '../constants/package-import.constants';
import { buildRecords, concreteMapping } from '../analysis/record-builder';
import { ParsedPackage } from '../parsers/package-source.types';
import {
  EntityImportAdapter,
  NormalisedRecord,
} from '../registry/import-registry.types';
import { EntityRegistryService } from '../registry/entity-registry.service';
import { MappingMemoryService } from './mapping-memory.service';
import { PackageAnalysisService } from './package-analysis.service';
import { PackageProgressService } from './package-progress.service';
import { PackageStoreService } from './package-store.service';
import {
  DataImportBatchRepository,
  hashPackageSelections,
} from '../repositories/data-import-batch.repository';

/** انتخاب یک جدول برای commit از بدنهٔ درخواست. */
export interface PackageCommitTableInput {
  name: string;
  entity: string;
  mapping: Record<string, string | null>;
  skip?: boolean;
  /** ضریب تبدیل مبلغ‌های بدون واحد به ریال (۱۰ برای تومان)؛ از مغایرت‌گیری می‌آید. */
  moneyToRial?: number;
}

/**
 * ثبت نهایی بستهٔ دیتابیس در ترتیب وابستگی موجودیت‌ها.
 *
 * همهٔ ردیف‌ها در یک «دستهٔ ورود» ثبت می‌شوند تا endpoint موجود undo بتواند کل
 * مهاجرت را یکجا بازگرداند. تکراری‌ها با کلید طبیعی رد و شمارش می‌شوند.
 */
@Injectable()
export class PackageCommitService {
  private readonly logger = new Logger(PackageCommitService.name);

  constructor(
    private readonly store: PackageStoreService,
    private readonly analysisService: PackageAnalysisService,
    private readonly registry: EntityRegistryService,
    private readonly progress: PackageProgressService,
    private readonly batchRepository: DataImportBatchRepository,
    @Optional() private readonly memory?: MappingMemoryService,
  ) {}

  /** ثبت انتخاب‌های کاربر در یک دستهٔ ورود واحد. */
  async commit(
    tenantId: string,
    packageId: string,
    tables: PackageCommitTableInput[],
    batchId: string,
  ): Promise<{ batchId: string }> {
    const state = await this.store.getState(tenantId, packageId);
    if (!state) {
      throw new BadRequestException('این بسته یافت نشد یا منقضی شده است.');
    }
    if (!state.analysis) {
      throw new BadRequestException('این بسته هنوز تحلیل نشده است.');
    }

    const selections = tables.filter((table) => !table.skip);
    const total = selections.reduce((sum, selection) => {
      const analysis = state.analysis?.tables.find(
        (item) => item.name === selection.name,
      );
      return sum + (analysis?.rowCount ?? 0);
    }, 0);

    const mappingHash = hashPackageSelections(selections);

    // Atomic idempotency reservation scoped by (tenant_id, 'package', file_hash, mapping_hash):
    // two parallel commits race on the unique partial index so only one writes rows.
    let existingBatchId: string | null = null;
    if (state.fileHash && typeof this.batchRepository.tryReserveBatch === 'function') {
      const reserved = await this.batchRepository.tryReserveBatch(tenantId, {
        id: batchId,
        entity: 'package',
        fileName: state.fileName,
        fileHash: state.fileHash,
        mappingHash,
        inserted: 0,
      });
      if (!reserved) {
        const existing = await this.batchRepository.findByFileHash(
          tenantId,
          state.fileHash,
          'package',
          mappingHash,
          undefined,
          true,
        );
        const resolvedId = existing?.id ?? batchId;
        await this.progress.set(tenantId, packageId, {
          phase: 'committed',
          done: total,
          total,
          inserted: {},
          skipped: { package: total },
          errors: [],
        });
        state.status = 'committed';
        state.batchId = resolvedId;
        await this.store.writeState(state);
        return { batchId: resolvedId };
      }
    } else {
      if (state.fileHash && typeof this.batchRepository.findByFileHash === 'function') {
        const existing = await this.batchRepository.findByFileHash(
          tenantId,
          state.fileHash,
          'package',
          mappingHash,
        );
        if (existing) {
          existingBatchId = existing.id;
        }
      }
      if (!existingBatchId) {
        await this.batchRepository.createBatch(tenantId, {
          id: batchId,
          entity: 'package',
          fileName: state.fileName,
          fileHash: state.fileHash,
          mappingHash,
          inserted: 0,
        });
      }
    }

    if (existingBatchId) {
      const existing = await this.batchRepository.findBatch(tenantId, existingBatchId);
      if (existing && existing.inserted > 0) {
        await this.progress.set(tenantId, packageId, {
          phase: 'committed',
          done: total,
          total,
          inserted: {},
          skipped: { package: total },
          errors: [],
        });
        state.status = 'committed';
        state.batchId = existingBatchId;
        await this.store.writeState(state);
        return { batchId: existingBatchId };
      }
    }

    await this.progress.set(tenantId, packageId, {
      phase: 'committing',
      done: 0,
      total,
      inserted: {},
      skipped: {},
      errors: [],
    });

    let parsed: ParsedPackage;
    try {
      parsed = await this.analysisService.openPackage(state);
    } catch (error) {
      await this.batchRepository.removeBatch(tenantId, batchId);
      throw error;
    }

    const inserted: Record<string, number> = {};
    const skipped: Record<string, number> = {};
    const errors: string[] = [];
    // Up to PER_ENTITY_ERRORS messages per entity so one noisy table cannot hide the others.
    const PER_ENTITY_ERRORS = 10;
    const errorCount = new Map<string, number>();
    const addError = (entity: string, message: string): void => {
      const count = errorCount.get(entity) ?? 0;
      if (count < PER_ENTITY_ERRORS) {
        errors.push(`[${entity}] ${message}`);
      }
      errorCount.set(entity, count + 1);
    };
    let totalInserted = 0;
    let done = 0;

    try {
      const orderedEntities = this.orderEntities(
        selections.map((selection) => selection.entity),
      );

      for (const entity of orderedEntities) {
        const adapter = this.registry.get(entity);
        if (!adapter) {
          errors.push(`آداپتور موجودیت «${entity}» یافت نشد.`);
          continue;
        }
        const entitySelections = selections.filter(
          (selection) => selection.entity === entity,
        );

        for (const selection of entitySelections) {
          const table = parsed.tables.find(
            (item) => item.name === selection.name,
          );
          const analysis = state.analysis?.tables.find(
            (item) => item.name === selection.name,
          );
          if (!table) {
            errors.push(`جدول «${selection.name}» یافت نشد.`);
            continue;
          }

          const mapping = concreteMapping(
            adapter,
            selection.mapping,
            analysis?.mapping ?? {},
          );
          const { records, errors: rowErrors } = buildRecords(
            adapter,
            table,
            mapping,
            { moneyToRial: selection.moneyToRial },
          );
          for (const message of rowErrors) {
            addError(entity, message);
          }

          const { unique, skippedCount } = await this.filterDuplicates(
            adapter,
            tenantId,
            records,
          );
          skipped[entity] = (skipped[entity] ?? 0) + skippedCount;

          const result = await adapter.commit(tenantId, unique, {
            migrationBatchId: batchId,
          });
          // Record the items straight away (not at the very end) so a later failure or crash
          // cannot orphan rows that this adapter call already wrote.
          const items = result.inserted.map((row) => ({
            ownerId: row.ownerId,
            rowNumber: row.rowNumber,
          }));
          for (let start = 0; start < items.length; start += 1000) {
            await this.batchRepository.addItems(
              tenantId,
              batchId,
              entity,
              items.slice(start, start + 1000),
            );
          }
          if (
            items.length > 0 &&
            typeof this.batchRepository.stampMigrationBatch === 'function'
          ) {
            await this.batchRepository.stampMigrationBatch(
              tenantId,
              batchId,
              entity,
              items.map((row) => row.ownerId),
            );
          }
          totalInserted += items.length;
          inserted[entity] = (inserted[entity] ?? 0) + result.inserted.length;
          for (const failure of result.failed) {
            addError(entity, `ردیف ${failure.rowNumber}: ${failure.message}`);
          }

          done += table.rowCount;
          await this.progress.set(tenantId, packageId, {
            phase: 'committing',
            done,
            total,
            inserted,
            skipped,
            errors: errors.slice(0, PACKAGE_MAX_ERRORS * 2),
          });
        }
      }
    } catch (error) {
      if (totalInserted === 0) {
        // Release reservation in the same unit of work so a failed package doesn't block re-import:
        await this.batchRepository.removeBatch(tenantId, batchId).catch(() => undefined);
        state.batchId = undefined;
        state.error = 'ثبت بسته با خطا متوقف شد؛ هیچ ردیفی درج نشد و رزرو دسته آزاد شد.';
      } else {
        await this.batchRepository.setInserted(tenantId, batchId, totalInserted);
        state.batchId = batchId;
        state.error = 'ثبت بسته با خطا متوقف شد؛ ردیف‌های ثبت‌شده تا اینجا را می‌توانید بازگردانی کنید.';
      }
      state.status = 'failed';
      await this.store.writeState(state);
      await this.progress.set(tenantId, packageId, {
        phase: 'failed',
        done,
        total,
        inserted,
        skipped,
        errors: [state.error, ...errors].slice(0, PACKAGE_MAX_ERRORS * 2),
      });
      this.logger.error(
        `[PACKAGE-IMPORT] ثبت بسته ${packageId} ناموفق بود: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    } finally {
      parsed.close();
    }

    if (totalInserted > 0) {
      await this.batchRepository.setInserted(tenantId, batchId, totalInserted);
    } else {
      await this.batchRepository.removeBatch(tenantId, batchId);
    }
    for (const [entity, count] of errorCount) {
      if (count > PER_ENTITY_ERRORS) {
        errors.push(`[${entity}] … و ${count - PER_ENTITY_ERRORS} خطای دیگر`);
      }
    }

    if (this.memory && totalInserted > 0) {
      for (const selection of selections) {
        const analysed = state.analysis?.tables.find((t) => t.name === selection.name);
        if (analysed?.signature && selection.entity) {
          const effective =
            Object.keys(selection.mapping ?? {}).length > 0 ? selection.mapping : analysed.mapping;
          await this.memory.remember(tenantId, analysed.signature, selection.entity, effective);
        }
      }
    }

    state.status = 'committed';
    state.batchId = batchId;
    await this.store.writeState(state);

    await this.progress.set(tenantId, packageId, {
      phase: 'committed',
      done,
      total,
      inserted,
      skipped,
      errors: errors.slice(0, PACKAGE_MAX_ERRORS * 2),
    });

    this.logger.log(
      `[PACKAGE-IMPORT] بسته ${packageId} در دسته ${batchId} ثبت شد (${totalInserted} ردیف).`,
    );

    return { batchId };
  }

  /** ترتیب موجودیت‌ها بر پایهٔ وابستگی (سپس هر موجودیت ناشناخته). */
  private orderEntities(entities: string[]): string[] {
    const unique = Array.from(new Set(entities));
    const ordered: string[] = [];
    for (const entity of PACKAGE_ENTITY_ORDER) {
      if (unique.includes(entity)) {
        ordered.push(entity);
      }
    }
    for (const entity of unique) {
      if (!ordered.includes(entity)) {
        ordered.push(entity);
      }
    }
    return ordered;
  }

  /** رد کردن تکراری‌ها بر پایهٔ کلید طبیعی موجودیت. */
  private async filterDuplicates(
    adapter: EntityImportAdapter,
    tenantId: string,
    records: NormalisedRecord[],
  ): Promise<{ unique: NormalisedRecord[]; skippedCount: number }> {
    const keyed = records.map((record) => ({
      record,
      keys: adapter.duplicateKeys(record),
    }));
    const allKeys = Array.from(new Set(keyed.flatMap((item) => item.keys)));

    let existing: string[] = [];
    if (allKeys.length > 0) {
      try {
        existing = await adapter.findExistingDuplicateKeys(tenantId, allKeys);
      } catch (error) {
        this.logger.warn(
          `[PACKAGE-IMPORT] بررسی تکراری‌ها ناموفق بود: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const existingSet = new Set(existing);
    const seen = new Set<string>();
    const unique: NormalisedRecord[] = [];
    let skippedCount = 0;

    for (const item of keyed) {
      const duplicate =
        item.keys.length > 0 &&
        item.keys.some((key) => existingSet.has(key) || seen.has(key));
      if (duplicate) {
        skippedCount += 1;
        continue;
      }
      for (const key of item.keys) {
        seen.add(key);
      }
      unique.push(item.record);
    }

    return { unique, skippedCount };
  }
}
