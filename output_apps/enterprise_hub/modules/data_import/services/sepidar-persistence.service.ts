import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { EntityManager, In, IsNull } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import {
  AccountLevel,
  AccountType,
  JournalEntryStatus,
  JournalEntryType,
} from '../../accounting/enums/accounting.enum';
import { MoneyFormatError, minorToDecimal, parseMinor } from '../../accounting/money';
import { ChartOfAccountEntity } from '../../accounting/entities/chart-of-account.entity';
import { CHART_TEMPLATES } from '../../accounting/constants/iran-chart-template';
import { JournalEntryEntity } from '../../accounting/entities/journal-entry.entity';
import { JournalEntryLineEntity } from '../../accounting/entities/journal-entry-line.entity';
import { JournalLineInput } from '../../accounting/repositories/accounting.repository';
import { AccountingService } from '../../accounting/services/accounting.service';
import { ChequeEntity } from '../../cheques/entities/cheque.entity';
import { ChequeStatus } from '../../cheques/enums/cheque.enum';
import { ChequesRepository } from '../../cheques/repositories/cheques.repository';
import { SayadRegistrationStatus } from '../../cheques/sayad/sayad';
import { DataImportBatchRepository } from '../repositories/data-import-batch.repository';
import { ImportMappingMemoryEntity } from '../entities/import-mapping-memory.entity';
import { CustomerGroup } from '../../parties/enums/customer-group.enum';
import { PartyRole } from '../../parties/enums/party-role.enum';
import { PartyEntity } from '../../parties/entities/party.entity';
import { StockItemEntity } from '../../inventory/entities/stock-item.entity';
import {
  SYNTHETIC_SEPIDAR_ACCOUNTS,
  SYNTHETIC_SEPIDAR_ITEMS,
  SYNTHETIC_SEPIDAR_OPENING_VOUCHER,
  SYNTHETIC_SEPIDAR_PARTIES,
  SepidarRawAccount,
  SepidarRawItem,
  SepidarRawParty,
  SepidarRawVoucherItem,
} from '../__fixtures__/synthetic-sepidar.fixture';
import {
  SYNTHETIC_SEPIDAR_CHEQUES,
  SepidarRawCheque,
} from '../__fixtures__/synthetic-sepidar-p2.fixture';
import {
  MappedChartAccount,
  MappedItemRecord,
  MappedOpeningLine,
  MappedPartyRecord,
  SepidarMappingAdapter,
} from '../migration/bak/sepidar-mapping.adapter';
import {
  MappedRoxiraCheque,
  SepidarChequesFifoAdapter,
} from '../migration/bak/sepidar-cheques-fifo.adapter';

export interface SepidarPersistenceCertificate {
  tenantId: string;
  certifiedAt: string;
  balanced: boolean;
  varianceMinor: string;
  counts: {
    accounts: number;
    parties: number;
    items: number;
    openingLines: number;
    cheques: number;
  };
  totals: {
    openingDebitMinor: string;
    openingCreditMinor: string;
    chequesAmountMinor: string;
  };
  canonicalSha256: string;
  idempotencySummary: {
    accountsInserted: number;
    accountsSkipped: number;
    partiesInserted: number;
    partiesSkipped: number;
    itemsInserted: number;
    itemsSkipped: number;
    openingVoucherCreated: boolean;
    chequesInserted: number;
    chequesSkipped: number;
    closedSkipped: number;
  };
  closedSkipped: number;
  migrationBatchId?: string;
}

export type SepidarImportAccountInput = SepidarRawAccount & {
  AccountType?: AccountType;
};

export interface SepidarImportInput {
  useSynthetic?: boolean;
  openingDate?: string;
  customerGroup?: CustomerGroup;
  accountTypeMap?: Record<string, AccountType>;
  accounts?: SepidarImportAccountInput[];
  parties?: SepidarRawParty[];
  items?: SepidarRawItem[];
  openingVoucher?: SepidarRawVoucherItem[];
  cheques?: SepidarRawCheque[];
}

const OPENING_ENTRY_NUMBER = 'JV-OPENING-SEPIDAR';
const MAX_SEPIDAR_RIAL = 999_999_999_999_999n;
const SEPIDAR_IDEMPOTENCY_ENTITY = 'sepidar_idempotency';
const SYNTHETIC_FLOAT_ACCOUNT_TYPES: Record<string, AccountType> = {
  'F-001': AccountType.EXPENSE,
  'F-002': AccountType.EXPENSE,
};

/**
 * Canonical Iranian chart of accounts group prefix mappings (1..9):
 * Sourced directly from iran-chart-template.ts (1=ASSET, 2=LIABILITY, 3=EQUITY, 4=REVENUE, 5=EXPENSE)
 * and extended to standard Iranian 9-group practice:
 * 6=EXPENSE (هزینه‌های توزیع و فروش، عمومی و اداری),
 * 7=REVENUE (سایر درآمدها),
 * 8=EXPENSE (هزینه‌های مالی و مالیات),
 * 9=EQUITY (حساب‌های انتظامی/آماری).
 */
const STANDARD_IRAN_GROUP_TYPES = new Map<string, AccountType>([
  ['1', AccountType.ASSET],
  ['2', AccountType.LIABILITY],
  ['3', AccountType.EQUITY],
  ['4', AccountType.REVENUE],
  ['5', AccountType.EXPENSE],
  ['6', AccountType.EXPENSE],
  ['7', AccountType.REVENUE],
  ['8', AccountType.EXPENSE],
  ['9', AccountType.EQUITY],
]);
for (const template of CHART_TEMPLATES) {
  for (const acc of template.accounts) {
    if (acc.level === AccountLevel.GROUP) {
      STANDARD_IRAN_GROUP_TYPES.set(acc.code, acc.accountType);
    }
  }
}

/**
 * Converts a whole-IRR Sepidar amount into scale-2 Roxira minor units via `parseMinor`.
 * Rejects fractional/over-scale floats and oversized amounts instead of rounding or
 * letting adapters treat whole IRR as scale-2 minor units.
 */
function parseSepidarRialToMinor(
  value: number | string | bigint,
  fieldName: string,
  lineId: number,
): bigint {
  let rialText: string;
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new BadRequestException(`Negative amount on line ${lineId} ${fieldName}: ${value}`);
    }
    rialText = value.toString();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new BadRequestException(
        `Invalid whole IRR integer on line ${lineId} ${fieldName}: ${value}`,
      );
    }
    rialText = String(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException(
        `Invalid whole IRR integer string on line ${lineId} ${fieldName}: "${value}"`,
      );
    }
    rialText = trimmed;
  } else {
    throw new BadRequestException(`Unsupported amount type on line ${lineId} ${fieldName}`);
  }

  if (BigInt(rialText) > MAX_SEPIDAR_RIAL) {
    throw new BadRequestException(
      `Amount exceeds numeric(18,2) limit on line ${lineId} ${fieldName}: ${rialText}`,
    );
  }

  try {
    return parseMinor(`${rialText}.00`);
  } catch (err) {
    if (err instanceof MoneyFormatError) {
      throw new BadRequestException(
        `Invalid Rial amount on line ${lineId} ${fieldName}: ${err.message}`,
      );
    }
    throw err;
  }
}

/**
 * Service for persisting Sepidar backup data into Roxira enterprise database (T88 / #774).
 *
 * Guarantees:
 * 1. Strict Tenant Isolation: All operations execute inside a single TenantScope transaction.
 * 2. Atomic All-or-Nothing Persistence: Validation (including zero-variance balance) runs before
 *    writes, and all 5 entity groups share one transaction so any error leaves zero partial data.
 * 3. Concurrency & Idempotency: Uses a per-tenant advisory lock, Idempotency-Key + request
 *    fingerprint verification (409 on payload mismatch), and composite cheque keys (sayadNumber or
 *    chequeNumber + bankName).
 * 4. DB-Verified Reconciliation Certificate: Queries persisted database rows to certify counts,
 *    totals, balance variance, and canonical SHA-256 digest.
 */
@Injectable()
export class SepidarPersistenceService {
  private readonly logger = new Logger(SepidarPersistenceService.name);

  constructor(
    private readonly mappingAdapter: SepidarMappingAdapter,
    private readonly chequesAdapter: SepidarChequesFifoAdapter,
    private readonly tenantScope: TenantScope,
    private readonly chequesRepository: ChequesRepository,
    private readonly accountingService: AccountingService,
    @Optional() private readonly batchRepository?: DataImportBatchRepository,
  ) {}

  async persistSepidarData(
    tenantId: string,
    input?: SepidarImportInput,
    idempotencyKey?: string,
  ): Promise<SepidarPersistenceCertificate> {
    const isSynthetic = input?.useSynthetic === true;
    if (isSynthetic) {
      const env = process.env.NODE_ENV;
      const explicitlyAllowed =
        env === 'test' ||
        env === 'development' ||
        process.env.ALLOW_SYNTHETIC_SEPIDAR_IMPORT === '1';
      if (env === 'production' || !explicitlyAllowed) {
        throw new BadRequestException(
          'Synthetic fixture import is disabled outside development/test environments.',
        );
      }
    }

    const rawAccounts: SepidarImportAccountInput[] = isSynthetic
      ? SYNTHETIC_SEPIDAR_ACCOUNTS
      : input?.accounts ?? [];
    const rawParties = isSynthetic
      ? SYNTHETIC_SEPIDAR_PARTIES
      : input?.parties ?? [];
    const rawItems = isSynthetic
      ? SYNTHETIC_SEPIDAR_ITEMS
      : input?.items ?? [];
    const rawVoucher = isSynthetic
      ? SYNTHETIC_SEPIDAR_OPENING_VOUCHER
      : input?.openingVoucher ?? [];
    const rawCheques = isSynthetic
      ? SYNTHETIC_SEPIDAR_CHEQUES
      : input?.cheques ?? [];

    if (
      !isSynthetic &&
      rawAccounts.length === 0 &&
      rawParties.length === 0 &&
      rawItems.length === 0 &&
      rawVoucher.length === 0 &&
      rawCheques.length === 0
    ) {
      throw new BadRequestException(
        'حداقل یک گروه داده سپیدار باید ارسال شود.',
      );
    }

    const explicitOpeningDate = input?.openingDate ?? null;
    if (explicitOpeningDate !== null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(explicitOpeningDate)) {
        throw new BadRequestException('Invalid openingDate value.');
      }
      const [y, m, d] = explicitOpeningDate.split('-').map((p) => Number(p));
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (
        dt.getUTCFullYear() !== y ||
        dt.getUTCMonth() !== m - 1 ||
        dt.getUTCDate() !== d
      ) {
        throw new BadRequestException('Invalid openingDate calendar date.');
      }
    }
    const openingDate = explicitOpeningDate
      ? new Date(explicitOpeningDate.includes('T') ? explicitOpeningDate : `${explicitOpeningDate}T00:00:00Z`)
      : new Date();
    if (Number.isNaN(openingDate.getTime())) {
      throw new BadRequestException('Invalid openingDate value.');
    }
    const customerGroup = input?.customerGroup ?? CustomerGroup.CONSUMER;

    // Step 1: In-memory mapping & structure validation (fails fast before any DB write).
    // All Sepidar amounts are whole IRR integers; validate strictly (reject floats/fractions)
    // and convert once through `parseMinor` into Roxira scale-2 minor units.
    let mappedAccounts: MappedChartAccount[];
    const explicitAccountTypesByCode = new Map<string, AccountType>();
    let mappedParties: MappedPartyRecord[];
    let mappedItems: MappedItemRecord[];
    let mappedOpeningLines: MappedOpeningLine[];
    let totalOpeningDebitMinor = 0n;
    let totalOpeningCreditMinor = 0n;
    let validCheques: MappedRoxiraCheque[];
    let closedSkipped = 0;

    try {
      const baseTypeMap = isSynthetic
        ? { ...SYNTHETIC_FLOAT_ACCOUNT_TYPES, ...(input?.accountTypeMap ?? {}) }
        : (input?.accountTypeMap ?? {});
      for (const [code, accType] of Object.entries(baseTypeMap)) {
        explicitAccountTypesByCode.set(code.trim(), accType);
      }
      for (const rawAcc of rawAccounts) {
        if (rawAcc.AccountType !== undefined) {
          explicitAccountTypesByCode.set(rawAcc.Code.trim(), rawAcc.AccountType);
        }
      }

      const openingAmountByIndex = new Map<
        number,
        {
          accountCode: string;
          floatingDetailCode: string | null;
          debitMinor: bigint;
          creditMinor: bigint;
        }
      >();
      for (let i = 0; i < rawVoucher.length; i++) {
        const line = rawVoucher[i];
        const debitMinor = parseSepidarRialToMinor(line.Debit, 'Debit', line.VoucherItemID);
        const creditMinor = parseSepidarRialToMinor(line.Credit, 'Credit', line.VoucherItemID);
        openingAmountByIndex.set(i, {
          accountCode: line.AccountCode.trim(),
          floatingDetailCode: line.FloatingDetailCode ? line.FloatingDetailCode.trim() : null,
          debitMinor,
          creditMinor,
        });
      }

      closedSkipped = 0;
      const openRawChequeInputs: SepidarRawCheque[] = [];
      const openRawCheques: Array<{
        chequeNumber: string;
        bankName: string | null;
        amountMinor: bigint;
      }> = [];
      for (const rawChq of rawCheques) {
        const isClosed =
          rawChq.State === 'cleared' || rawChq.State === 'returned' || rawChq.State === 'bounced';
        if (isClosed) {
          closedSkipped++;
          continue;
        }
        const amountMinor = parseSepidarRialToMinor(rawChq.Amount, 'Amount', rawChq.ChequeId);
        if (amountMinor <= 0n) {
          throw new BadRequestException(
            `Invalid Sepidar cheque ${rawChq.ChequeNumber}: Amount must be positive`,
          );
        }
        openRawChequeInputs.push(rawChq);
        openRawCheques.push({
          chequeNumber: rawChq.ChequeNumber.trim(),
          bankName: rawChq.BankName ? rawChq.BankName.trim() : null,
          amountMinor,
        });
      }

      mappedAccounts = this.mappingAdapter.mapAccounts(rawAccounts);
      // Fail fast before opening DB transaction if any account prefix lacks valid Iranian COA group & no explicit AccountType
      for (const acc of mappedAccounts) {
        this.resolveAccountType(acc.code, explicitAccountTypesByCode.get(acc.code));
      }
      mappedParties = this.mappingAdapter.mapParties(rawParties);
      mappedItems = this.mappingAdapter.mapItems(rawItems);

      const mappedOpeningResult = this.mappingAdapter.mapOpeningBalance(rawVoucher, {
        requireBalanced: rawVoucher.length > 0,
      });
      if (mappedOpeningResult.lines.length !== rawVoucher.length) {
        throw new BadRequestException('Opening voucher mapped line count mismatch.');
      }
      mappedOpeningLines = mappedOpeningResult.lines.map((line, i) => {
        const rawConverted = openingAmountByIndex.get(i);
        if (
          !rawConverted ||
          rawConverted.accountCode !== line.accountCode ||
          rawConverted.floatingDetailCode !== (line.floatingDetailCode ?? null)
        ) {
          throw new BadRequestException(
            `Opening voucher line alignment mismatch at index ${i} (${line.accountCode}).`,
          );
        }
        totalOpeningDebitMinor += rawConverted.debitMinor;
        totalOpeningCreditMinor += rawConverted.creditMinor;
        return {
          ...line,
          debitMinor: rawConverted.debitMinor,
          creditMinor: rawConverted.creditMinor,
        };
      });

      const mappedCheques = this.chequesAdapter.mapCheques(openRawChequeInputs);
      if (mappedCheques.errors.length > 0) {
        const firstErr = mappedCheques.errors[0];
        throw new BadRequestException(
          `Invalid Sepidar cheque ${firstErr.chequeNumber}: ${firstErr.reason}`,
        );
      }
      if (mappedCheques.validCheques.length !== openRawCheques.length) {
        throw new BadRequestException('Sepidar open cheques alignment count mismatch.');
      }
      validCheques = mappedCheques.validCheques.map((chq, idx) => {
        const matched = openRawCheques[idx];
        const matchedBank = matched?.bankName ? matched.bankName.trim() : null;
        const chqBank = chq.bankName ? chq.bankName.trim() : null;
        if (
          !matched ||
          matched.chequeNumber !== chq.chequeNumber ||
          matchedBank !== chqBank
        ) {
          throw new BadRequestException(
            `Sepidar cheque alignment mismatch at index ${idx} (${chq.chequeNumber}).`,
          );
        }
        return {
          ...chq,
          amountMinor: matched.amountMinor,
        };
      });
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Invalid Sepidar payload',
      );
    }

    const totalChequesAmountMinor = validCheques.reduce(
      (sum, c) => sum + c.amountMinor,
      0n,
    );

    const requestFingerprint = this.computeRequestFingerprint(tenantId, {
      openingDate: explicitOpeningDate,
      customerGroup,
      accounts: mappedAccounts.map((a) => ({
        code: a.code,
        name: a.name,
        level: a.level,
        parentCode: a.parentCode ?? null,
        accountType: this.resolveAccountType(a.code, explicitAccountTypesByCode.get(a.code)),
      })),
      parties: mappedParties.map((p) => ({
        code: p.code,
        name: p.name,
        role: p.role,
        customerGroup,
        nationalId: p.nationalId ?? null,
        economicCode: p.economicCode ?? null,
        phone: p.phone ?? null,
      })),
      items: mappedItems.map((i) => ({
        sku: i.sku,
        name: i.name,
        barcode: i.barcode || i.sku,
        primaryUnit: i.primaryUnit,
        secondaryUnit: i.secondaryUnit ?? null,
        unitRatio: i.unitRatio !== null && i.unitRatio !== undefined ? String(i.unitRatio) : null,
      })),
      openingLines: mappedOpeningLines.map((l) => ({
        accountCode: l.accountCode,
        floatingDetailCode: l.floatingDetailCode ?? null,
        debitMinor: l.debitMinor.toString(),
        creditMinor: l.creditMinor.toString(),
        description: l.description ?? null,
      })),
      cheques: validCheques.map((c) => ({
        chequeNumber: c.chequeNumber,
        sayadNumber: c.sayadNumber,
        bankName: c.bankName ?? null,
        direction: c.direction,
        amountMinor: c.amountMinor.toString(),
        issueDate: c.issueDate,
        dueDate: c.dueDate,
        partyName: c.partyName,
        partyCode: c.partyCode ?? null,
        receiverNationalId: c.receiverNationalId ?? null,
        spentToName: c.spentToName ?? null,
        spentToCode: c.spentToCode ?? null,
        spentToNationalId: c.spentToNationalId ?? null,
        status: c.status ?? ChequeStatus.REGISTERED,
        description: c.description ?? null,
      })),
      totals: {
        openingDebitMinor: totalOpeningDebitMinor,
        openingCreditMinor: totalOpeningCreditMinor,
        chequesAmountMinor: totalChequesAmountMinor,
      },
    });

    // Step 2: Single atomic TenantScope transaction across all 5 entity groups
    return this.tenantScope.run(tenantId, async (em: EntityManager) => {
      if (typeof em.query === 'function') {
        await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `sepidar_persist:${tenantId}`,
        ]);
      }

      let isIdempotencyReplay = false;
      if (idempotencyKey) {
        const entryRepo = em.getRepository(JournalEntryEntity);
        const existingByKey = await entryRepo.findOne({
          where: { tenantId, idempotencyKey },
        });
        if (
          existingByKey &&
          existingByKey.idempotencyFingerprint &&
          existingByKey.idempotencyFingerprint !== requestFingerprint
        ) {
          throw new ConflictException(
            `Idempotency-Key "${idempotencyKey}" was already used with a different Sepidar payload.`,
          );
        }

        const idemRepo = em.getRepository(ImportMappingMemoryEntity);
        const idemSignature = crypto
          .createHash('sha256')
          .update(`sepidar_idempotency:${tenantId}:${idempotencyKey}`)
          .digest('hex');
        const existingRecord = await idemRepo.findOne({
          where: { tenantId, signature: idemSignature },
        });
        if (existingRecord) {
          const recordedFp = (existingRecord.mapping as { fingerprint?: string } | null)?.fingerprint;
          if (recordedFp && recordedFp !== requestFingerprint) {
            throw new ConflictException(
              `Idempotency-Key "${idempotencyKey}" was already used with a different Sepidar payload.`,
            );
          }
          isIdempotencyReplay = true;
          existingRecord.uses = (existingRecord.uses || 0) + 1;
          existingRecord.updatedAt = new Date();
          await idemRepo.save(existingRecord);
        } else {
          const now = new Date();
          await idemRepo.save(
            idemRepo.create({
              id: crypto.randomUUID(),
              tenantId,
              signature: idemSignature,
              entity: SEPIDAR_IDEMPOTENCY_ENTITY,
              mapping: { idempotencyKey, fingerprint: requestFingerprint } as unknown as Record<
                string,
                string | null
              >,
              uses: 1,
              createdAt: now,
              updatedAt: now,
            }),
          );
        }
      }

      // Allocated before persistOpeningVoucher because posted vouchers are immutable after INSERT,
      // while data_import_batches is only persisted inside this same transaction when totalInserted > 0.
      const plannedBatchId =
        !isIdempotencyReplay && this.batchRepository && typeof em.query === 'function'
          ? crypto.randomUUID()
          : undefined;

      const accountResult = await this.persistAccounts(
        tenantId,
        mappedAccounts,
        explicitAccountTypesByCode,
        em,
        isIdempotencyReplay,
      );
      const partyResult = await this.persistParties(
        tenantId,
        mappedParties,
        customerGroup,
        em,
        isIdempotencyReplay,
      );
      const itemResult = await this.persistItems(
        tenantId,
        mappedItems,
        em,
        isIdempotencyReplay,
      );
      const voucherResult = await this.persistOpeningVoucher(
        tenantId,
        mappedOpeningLines,
        openingDate,
        explicitOpeningDate,
        idempotencyKey,
        requestFingerprint,
        em,
        isIdempotencyReplay,
        plannedBatchId,
      );
      const chequeResult = await this.persistCheques(
        tenantId,
        validCheques,
        em,
        isIdempotencyReplay,
      );

      let migrationBatchId: string | undefined;
      const totalInserted =
        accountResult.inserted +
        partyResult.inserted +
        itemResult.inserted +
        (voucherResult.entryId ? 1 : 0) +
        chequeResult.inserted;
      if (
        plannedBatchId &&
        totalInserted > 0 &&
        this.batchRepository &&
        typeof em.query === 'function'
      ) {
        migrationBatchId = plannedBatchId;
        await this.batchRepository.createBatch(
          tenantId,
          {
            id: migrationBatchId,
            entity: 'sepidar-migration',
            fileName: 'sepidar-cutover',
            fileHash: null,
            mappingHash: null,
            inserted: totalInserted,
          },
          em,
        );
        const groups: Array<{ entityKey: string; ids: number[] }> = [
          { entityKey: 'accounting-accounts', ids: accountResult.insertedIds },
          { entityKey: 'parties', ids: partyResult.insertedIds },
          { entityKey: 'inventory-items', ids: itemResult.insertedIds },
          {
            entityKey: 'accounting-opening-balances',
            ids: voucherResult.entryId ? [voucherResult.entryId] : [],
          },
          { entityKey: 'cheques', ids: chequeResult.insertedIds },
        ];
        for (const group of groups) {
          if (group.ids.length === 0) continue;
          await this.batchRepository.addItems(
            tenantId,
            migrationBatchId,
            group.entityKey,
            group.ids.map((ownerId, idx) => ({ ownerId, rowNumber: idx + 1 })),
            em,
          );
          await this.batchRepository.stampMigrationBatch(
            tenantId,
            migrationBatchId,
            group.entityKey,
            group.ids,
            em,
          );
        }
      }

      // Step 3: Reconcile certificate from actual persisted database rows
      const certificate = await this.buildDbReconciliationCertificate(
        tenantId,
        mappedAccounts,
        mappedParties,
        mappedItems,
        validCheques,
        {
          accountsInserted: accountResult.inserted,
          accountsSkipped: accountResult.skipped,
          partiesInserted: partyResult.inserted,
          partiesSkipped: partyResult.skipped,
          itemsInserted: itemResult.inserted,
          itemsSkipped: itemResult.skipped,
          openingVoucherCreated: voucherResult.created,
          chequesInserted: chequeResult.inserted,
          chequesSkipped: chequeResult.skipped,
          closedSkipped,
        },
        em,
      );
      return migrationBatchId ? { ...certificate, migrationBatchId } : certificate;
    });
  }

  /**
   * Uses explicit AccountType if supplied; otherwise checks standard Iranian COA group prefix
   * across all standard Iranian groups 1..9 (1=ASSET, 2=LIABILITY, 3=EQUITY, 4=REVENUE, 5=EXPENSE,
   * 6=EXPENSE, 7=REVENUE, 8=EXPENSE, 9=EQUITY).
   * Any non-standard prefix (e.g. '0', 'X', or unmapped prefix) requires an explicit AccountType or accountTypeMap entry.
   */
  private resolveAccountType(code: string, explicitType?: AccountType): AccountType {
    if (explicitType !== undefined) {
      return explicitType;
    }
    const groupPrefix = code.charAt(0);
    const standardType = STANDARD_IRAN_GROUP_TYPES.get(groupPrefix);
    if (standardType !== undefined) {
      return standardType;
    }
    throw new BadRequestException(
      `Account "${code}" has non-standard prefix "${groupPrefix}": requires an explicit AccountType or accountTypeMap entry.`,
    );
  }

  private async persistAccounts(
    tenantId: string,
    accounts: MappedChartAccount[],
    explicitAccountTypesByCode: Map<string, AccountType>,
    em: EntityManager,
    isIdempotencyReplay = false,
  ): Promise<{ inserted: number; skipped: number; insertedIds: number[] }> {
    const repo = em.getRepository(ChartOfAccountEntity);
    let inserted = 0;
    let skipped = 0;
    const insertedIds: number[] = [];

    const sorted = [...accounts].sort((a, b) => a.level - b.level);

    for (const acc of sorted) {
      let levelEnum: AccountLevel | null = null;
      switch (acc.level) {
        case 1: levelEnum = AccountLevel.GROUP; break;
        case 2: levelEnum = AccountLevel.KOL; break;
        case 3: levelEnum = AccountLevel.MOEIN; break;
        case 4: levelEnum = AccountLevel.TAFSILI; break;
        default:
          throw new BadRequestException(
            `Unsupported account level ${acc.level} for account "${acc.code}". Expected 1..4.`,
          );
      }

      const accountType = this.resolveAccountType(
        acc.code,
        explicitAccountTypesByCode.get(acc.code),
      );

      const existing = await repo.findOne({ where: { tenantId, code: acc.code } });
      if (existing) {
        if (!isIdempotencyReplay) {
          if (
            existing.name !== acc.name ||
            existing.level !== levelEnum ||
            (existing.parentCode ?? null) !== (acc.parentCode ?? null) ||
            existing.accountType !== accountType
          ) {
            throw new ConflictException(
              `Account ${acc.code} already exists in database with conflicting attributes.`,
            );
          }
        }
        skipped++;
        continue;
      }

      const entity = repo.create({
        tenantId,
        code: acc.code,
        name: acc.name,
        accountType,
        currency: 'IRR',
        balance: '0.00', // ChartOfAccountEntity.balance is string numeric(18,2)
        level: levelEnum,
        parentCode: acc.parentCode ?? null,
      });

      const saved = await repo.save(entity);
      if (saved?.id) insertedIds.push(saved.id);
      inserted++;
    }

    return { inserted, skipped, insertedIds };
  }

  private async persistParties(
    tenantId: string,
    parties: MappedPartyRecord[],
    customerGroup: CustomerGroup,
    em: EntityManager,
    isIdempotencyReplay = false,
  ): Promise<{ inserted: number; skipped: number; insertedIds: number[] }> {
    const repo = em.getRepository(PartyEntity);
    let inserted = 0;
    let skipped = 0;
    const insertedIds: number[] = [];

    for (const p of parties) {
      let roleEnum = PartyRole.CUSTOMER;
      if (p.role === 'customer') roleEnum = PartyRole.CUSTOMER;
      else if (p.role === 'supplier') roleEnum = PartyRole.SUPPLIER;
      else if (p.role === 'both') roleEnum = PartyRole.BOTH;
      else {
        throw new BadRequestException(
          `Unsupported party role "${p.role}" for party "${p.code}". Expected "customer", "supplier", or "both".`,
        );
      }

      const existing = await repo.findOne({ where: { tenantId, code: p.code } });
      if (existing) {
        if (!isIdempotencyReplay) {
          if (
            existing.name !== p.name ||
            existing.role !== roleEnum ||
            existing.customerGroup !== customerGroup ||
            (existing.nationalId ?? null) !== (p.nationalId ?? null) ||
            (existing.economicCode ?? null) !== (p.economicCode ?? null) ||
            (existing.phone ?? null) !== (p.phone ?? null)
          ) {
            throw new ConflictException(
              `Party ${p.code} already exists in database with conflicting attributes.`,
            );
          }
        }
        skipped++;
        continue;
      }

      const entity = repo.create({
        tenantId,
        code: p.code,
        name: p.name,
        role: roleEnum,
        customerGroup,
        nationalId: p.nationalId ?? null,
        economicCode: p.economicCode ?? null,
        phone: p.phone ?? null,
        active: true,
      });

      const saved = await repo.save(entity);
      if (saved?.id) insertedIds.push(saved.id);
      inserted++;
    }

    return { inserted, skipped, insertedIds };
  }

  private async persistItems(
    tenantId: string,
    items: MappedItemRecord[],
    em: EntityManager,
    isIdempotencyReplay = false,
  ): Promise<{ inserted: number; skipped: number; insertedIds: number[] }> {
    const repo = em.getRepository(StockItemEntity);
    let inserted = 0;
    let skipped = 0;
    const insertedIds: number[] = [];

    for (const item of items) {
      if (
        item.unitRatio !== null &&
        item.unitRatio !== undefined &&
        !/^\d+(\.\d{1,4})?$/.test(item.unitRatio)
      ) {
        throw new BadRequestException(`Invalid unitRatio "${item.unitRatio}" for item ${item.sku}`);
      }

      const expectedBarcode = item.barcode || item.sku;
      const expectedUnit = item.primaryUnit ?? 'piece';
      const expectedSecondaryUnit = item.secondaryUnit ?? null;
      const expectedRatio =
        item.unitRatio !== null && item.unitRatio !== undefined ? Number(item.unitRatio) : null;

      const existing = await repo.findOne({ where: { tenantId, sku: item.sku } });
      if (existing) {
        if (!isIdempotencyReplay) {
          const existingRatio =
            existing.unitRatio !== null && existing.unitRatio !== undefined
              ? Number(existing.unitRatio)
              : null;
          if (
            existing.name !== item.name ||
            (existing.barcode ?? null) !== expectedBarcode ||
            (existing.primaryUnit ?? 'piece') !== expectedUnit ||
            (existing.secondaryUnit ?? null) !== expectedSecondaryUnit ||
            existingRatio !== expectedRatio
          ) {
            throw new ConflictException(
              `Stock item ${item.sku} already exists in database with conflicting attributes.`,
            );
          }
        }
        skipped++;
        continue;
      }

      const entity = repo.create({
        tenantId,
        sku: item.sku,
        name: item.name,
        barcode: expectedBarcode,
        quantity: 0,
        minQuantity: 0,
        primaryUnit: expectedUnit,
        secondaryUnit: expectedSecondaryUnit,
        unitRatio: expectedRatio,
      });

      const saved = await repo.save(entity);
      if (saved?.id) insertedIds.push(saved.id);
      inserted++;
    }

    return { inserted, skipped, insertedIds };
  }

  private async persistOpeningVoucher(
    tenantId: string,
    lines: MappedOpeningLine[],
    openingDate: Date,
    explicitOpeningDate: string | null,
    idempotencyKey: string | undefined,
    requestFingerprint: string,
    em: EntityManager,
    isIdempotencyReplay = false,
    migrationBatchId?: string,
  ): Promise<{ created: boolean; entryId?: number }> {
    const entryRepo = em.getRepository(JournalEntryEntity);
    const lineRepo = em.getRepository(JournalEntryLineEntity);
    const accountRepo = em.getRepository(ChartOfAccountEntity);

    const existing = await entryRepo.findOne({
      where: { tenantId, entryNumber: OPENING_ENTRY_NUMBER },
    });
    if (existing) {
      if (idempotencyKey && existing.idempotencyKey === idempotencyKey) {
        if (
          !existing.idempotencyFingerprint ||
          existing.idempotencyFingerprint !== requestFingerprint
        ) {
          throw new ConflictException(
            `Idempotency-Key "${idempotencyKey}" reused with a different opening voucher payload.`,
          );
        }
      }

      if (!isIdempotencyReplay) {
        const existingIsoDate = new Date(existing.date).toISOString().slice(0, 10);
        const targetIsoDate = openingDate.toISOString().slice(0, 10);
        if (explicitOpeningDate !== null && existingIsoDate !== targetIsoDate) {
          throw new ConflictException(
            `Opening voucher ${OPENING_ENTRY_NUMBER} already exists in database with a different openingDate.`,
          );
        }

        if (lines.length > 0) {
          const storedLines = await lineRepo.find({
            where: { tenantId, journalEntryId: existing.id },
          });
          const storedDebit = storedLines.reduce((s, l) => s + parseMinor(l.debit), 0n);
          const storedCredit = storedLines.reduce((s, l) => s + parseMinor(l.credit), 0n);
          const incomingDebit = lines.reduce((s, l) => s + l.debitMinor, 0n);
          const incomingCredit = lines.reduce((s, l) => s + l.creditMinor, 0n);
          if (
            storedLines.length !== lines.length ||
            storedDebit !== incomingDebit ||
            storedCredit !== incomingCredit
          ) {
            throw new ConflictException(
              `Opening voucher ${OPENING_ENTRY_NUMBER} already exists in database with different lines or totals.`,
            );
          }

          const storedAccIds = Array.from(new Set(storedLines.map((l) => l.accountId)));
          const storedAccounts =
            storedAccIds.length > 0
              ? await accountRepo.find({ where: { tenantId, id: In(storedAccIds) } })
              : [];
          const idToCode = new Map(storedAccounts.map((a) => [a.id, a.code]));
          const normalizeLineKey = (
            code: string,
            partyCode: string | null | undefined,
            debit: bigint,
            credit: bigint,
          ) => `${code}|${partyCode ?? ''}|${debit.toString()}|${credit.toString()}`;
          const storedSignatures = storedLines
            .map((l) =>
              normalizeLineKey(
                idToCode.get(l.accountId) ?? String(l.accountId),
                l.partyCode,
                parseMinor(l.debit),
                parseMinor(l.credit),
              ),
            )
            .sort();
          const incomingSignatures = lines
            .map((l) =>
              normalizeLineKey(l.accountCode, l.floatingDetailCode, l.debitMinor, l.creditMinor),
            )
            .sort();
          const exactMatch = storedSignatures.every((sig, idx) => sig === incomingSignatures[idx]);
          if (!exactMatch) {
            throw new ConflictException(
              `Opening voucher ${OPENING_ENTRY_NUMBER} already exists in database with different account breakdown.`,
            );
          }
        }
      }

      return { created: false };
    }

    if (lines.length === 0) {
      return { created: false };
    }

    const totalDebit = lines.reduce((s, l) => s + l.debitMinor, 0n);
    const totalCredit = lines.reduce((s, l) => s + l.creditMinor, 0n);
    if (totalDebit !== totalCredit) {
      throw new BadRequestException(
        `Opening balance voucher is unbalanced: Debit (${totalDebit}) != Credit (${totalCredit})`,
      );
    }

    // Verify all referenced accounts exist BEFORE inserting the voucher header
    const accountByCode = new Map<string, ChartOfAccountEntity>();
    for (const l of lines) {
      if (!accountByCode.has(l.accountCode)) {
        const acc = await accountRepo.findOne({ where: { tenantId, code: l.accountCode } });
        if (!acc) {
          throw new BadRequestException(
            `Account ${l.accountCode} not found in chart of accounts for opening balance line`,
          );
        }
        accountByCode.set(l.accountCode, acc);
      }
    }

    const lineInputs: JournalLineInput[] = lines.map((l) => {
      const acc = accountByCode.get(l.accountCode)!;
      return {
        accountId: acc.id,
        debitMinor: l.debitMinor,
        creditMinor: l.creditMinor,
        currency: 'IRR',
        partyCode: l.floatingDetailCode ?? null,
        description: l.description ?? 'مانده اول دوره سپیدار',
      };
    });

    const entry = await this.accountingService.persistImportedOpeningEntry(
      tenantId,
      {
        entryNumber: OPENING_ENTRY_NUMBER,
        date: openingDate,
        description: 'سند افتتاحیه انتقال از سپیدار سیستم',
        status: JournalEntryStatus.POSTED,
        entryType: JournalEntryType.NORMAL,
        idempotencyKey: idempotencyKey ?? null,
        idempotencyFingerprint: requestFingerprint,
        ...(migrationBatchId ? { migrationBatchId } : {}),
      },
      lineInputs,
      em,
    );

    return { created: true, entryId: entry?.id };
  }

  private async persistCheques(
    tenantId: string,
    cheques: MappedRoxiraCheque[],
    em: EntityManager,
    isIdempotencyReplay = false,
  ): Promise<{ inserted: number; skipped: number; insertedIds: number[] }> {
    const repo = em.getRepository(ChequeEntity);
    let inserted = 0;
    let skipped = 0;
    const insertedIds: number[] = [];

    for (const c of cheques) {
      let existing: ChequeEntity | null = null;
      if (c.sayadNumber) {
        existing = await repo.findOne({ where: { tenantId, sayadNumber: c.sayadNumber } });
      } else {
        existing = await repo.findOne({
          where: {
            tenantId,
            chequeNumber: c.chequeNumber,
            bankName: c.bankName ? c.bankName : IsNull(),
          },
        });
      }

      if (existing) {
        if (!isIdempotencyReplay) {
          const expectedStatus = c.status ?? ChequeStatus.REGISTERED;
          const expectedDescription = c.description ?? 'انتقال چک اول دوره از سپیدار';
          if (
            parseMinor(existing.amount) !== c.amountMinor ||
            existing.direction !== c.direction ||
            existing.issueDate !== c.issueDate ||
            existing.dueDate !== c.dueDate ||
            (existing.bankName ?? null) !== (c.bankName ?? null) ||
            existing.partyName !== c.partyName ||
            (existing.partyCode ?? null) !== (c.partyCode ?? null) ||
            (existing.receiverNationalId ?? null) !== (c.receiverNationalId ?? null) ||
            (existing.spentToName ?? null) !== (c.spentToName ?? null) ||
            (existing.spentToCode ?? null) !== (c.spentToCode ?? null) ||
            (existing.spentToNationalId ?? null) !== (c.spentToNationalId ?? null) ||
            (existing.description ?? null) !== expectedDescription ||
            existing.status !== expectedStatus
          ) {
            throw new ConflictException(
              `Cheque ${c.chequeNumber} already exists in database with conflicting attributes or amount.`,
            );
          }
        }
        skipped++;
        continue;
      }

      const targetStatus = c.status ?? ChequeStatus.REGISTERED;
      const expectedDescription = c.description ?? 'انتقال چک اول دوره از سپیدار';
      const saved = await this.chequesRepository.create(
        tenantId,
        {
          direction: c.direction,
          sayadNumber: c.sayadNumber || null,
          sayadVerified: false,
          sayadVerifiedBy: null,
          sayadVerifiedAt: null,
          sayadRegistrationStatus: SayadRegistrationStatus.UNKNOWN,
          chequeNumber: c.chequeNumber,
          bankName: c.bankName ?? null,
          amount: minorToDecimal(c.amountMinor),
          issueDate: c.issueDate,
          dueDate: c.dueDate,
          partyName: c.partyName,
          partyCode: c.partyCode ?? null,
          receiverNationalId: c.receiverNationalId ?? null,
          description: expectedDescription,
        },
        em,
      );

      if (
        targetStatus !== ChequeStatus.REGISTERED ||
        c.spentToName ||
        c.spentToCode ||
        c.spentToNationalId
      ) {
        await this.chequesRepository.updateStatus(
          tenantId,
          saved.id,
          {
            status: targetStatus,
            spentToName: c.spentToName ?? null,
            spentToCode: c.spentToCode ?? null,
            spentToNationalId: c.spentToNationalId ?? null,
          },
          em,
        );
        saved.status = targetStatus;
      }

      await this.chequesRepository.addEvent(
        tenantId,
        {
          chequeId: saved.id,
          fromStatus: null,
          toStatus: saved.status,
          eventDate: saved.issueDate,
          journalEntryId: null,
          amount: null,
          note: 'انتقال چک اول دوره از سپیدار',
        },
        em,
      );
      if (saved?.id) insertedIds.push(saved.id);
      inserted++;
    }

    return { inserted, skipped, insertedIds };
  }

  private async buildDbReconciliationCertificate(
    tenantId: string,
    mappedAccounts: MappedChartAccount[],
    mappedParties: MappedPartyRecord[],
    mappedItems: MappedItemRecord[],
    validCheques: MappedRoxiraCheque[],
    idempotencySummary: SepidarPersistenceCertificate['idempotencySummary'],
    em: EntityManager,
  ): Promise<SepidarPersistenceCertificate> {
    const accountRepo = em.getRepository(ChartOfAccountEntity);
    const partyRepo = em.getRepository(PartyEntity);
    const itemRepo = em.getRepository(StockItemEntity);
    const entryRepo = em.getRepository(JournalEntryEntity);
    const lineRepo = em.getRepository(JournalEntryLineEntity);
    const chequeRepo = em.getRepository(ChequeEntity);

    const dbAccounts =
      mappedAccounts.length > 0
        ? await accountRepo.find({
            where: { tenantId, code: In(mappedAccounts.map((a) => a.code)) },
          })
        : [];
    const dbParties =
      mappedParties.length > 0
        ? await partyRepo.find({
            where: { tenantId, code: In(mappedParties.map((p) => p.code)) },
          })
        : [];
    const dbItems =
      mappedItems.length > 0
        ? await itemRepo.find({
            where: { tenantId, sku: In(mappedItems.map((i) => i.sku)) },
          })
        : [];

    const dbEntry = await entryRepo.findOne({
      where: { tenantId, entryNumber: OPENING_ENTRY_NUMBER },
    });
    const dbLines = dbEntry
      ? await lineRepo.find({ where: { tenantId, journalEntryId: dbEntry.id } })
      : [];

    const accountIdToCode = new Map<number, string>();
    if (dbLines.length > 0) {
      const lineAccountIds = Array.from(new Set(dbLines.map((l) => l.accountId)));
      const lineAccounts = await accountRepo.find({
        where: { tenantId, id: In(lineAccountIds) },
      });
      for (const a of lineAccounts) accountIdToCode.set(a.id, a.code);
    }

    const dbCheques: ChequeEntity[] = [];
    const seenChequeIds = new Set<number>();
    for (const c of validCheques) {
      let found: ChequeEntity | null = null;
      if (c.sayadNumber) {
        found = await chequeRepo.findOne({ where: { tenantId, sayadNumber: c.sayadNumber } });
      } else {
        found = await chequeRepo.findOne({
          where: {
            tenantId,
            chequeNumber: c.chequeNumber,
            bankName: c.bankName ? c.bankName : IsNull(),
          },
        });
      }
      if (found && !seenChequeIds.has(found.id)) {
        seenChequeIds.add(found.id);
        dbCheques.push(found);
      }
    }

    const openingDebitMinor = dbLines.reduce((s, l) => s + parseMinor(l.debit), 0n);
    const openingCreditMinor = dbLines.reduce((s, l) => s + parseMinor(l.credit), 0n);
    const varianceMinor = openingDebitMinor - openingCreditMinor;
    const chequesAmountMinor = dbCheques.reduce((s, c) => s + parseMinor(c.amount), 0n);

    const levelToNumber = (lvl: AccountLevel | null): number => {
      switch (lvl) {
        case AccountLevel.GROUP: return 1;
        case AccountLevel.KOL: return 2;
        case AccountLevel.MOEIN: return 3;
        case AccountLevel.TAFSILI: return 4;
        default: return 0;
      }
    };

    const canonicalSha256 = this.computeCanonicalSha256(tenantId, {
      accounts: dbAccounts.map((a) => ({
        code: a.code,
        name: a.name,
        level: levelToNumber(a.level),
        parentCode: a.parentCode ?? null,
      })),
      parties: dbParties.map((p) => ({
        code: p.code,
        name: p.name,
        role: p.role,
        nationalId: p.nationalId ?? null,
      })),
      items: dbItems.map((i) => ({
        sku: i.sku,
        name: i.name,
        barcode: i.barcode ?? null,
        primaryUnit: i.primaryUnit ?? 'piece',
      })),
      openingLines: dbLines.map((l) => ({
        accountCode: accountIdToCode.get(l.accountId) ?? String(l.accountId),
        floatingDetailCode: l.partyCode ?? null,
        debitMinor: parseMinor(l.debit).toString(),
        creditMinor: parseMinor(l.credit).toString(),
      })),
      cheques: dbCheques.map((c) => ({
        chequeNumber: c.chequeNumber,
        sayadNumber: c.sayadNumber ?? '',
        bankName: c.bankName ?? null,
        direction: c.direction,
        amountMinor: parseMinor(c.amount).toString(),
        dueDate: c.dueDate,
      })),
      totals: {
        openingDebitMinor,
        openingCreditMinor,
        chequesAmountMinor,
      },
    });

    return {
      tenantId,
      certifiedAt: new Date().toISOString(),
      balanced: varianceMinor === 0n,
      varianceMinor: varianceMinor.toString(),
      counts: {
        accounts: dbAccounts.length,
        parties: dbParties.length,
        items: dbItems.length,
        openingLines: dbLines.length,
        cheques: dbCheques.length,
      },
      totals: {
        openingDebitMinor: openingDebitMinor.toString(),
        openingCreditMinor: openingCreditMinor.toString(),
        chequesAmountMinor: chequesAmountMinor.toString(),
      },
      canonicalSha256,
      idempotencySummary,
      closedSkipped: idempotencySummary.closedSkipped,
    };
  }

  private computeRequestFingerprint(
    tenantId: string,
    data: {
      openingDate: string | null;
      customerGroup: CustomerGroup;
      accounts: Array<{
        code: string;
        name: string;
        level: number;
        parentCode: string | null;
        accountType: AccountType;
      }>;
      parties: Array<{
        code: string;
        name: string;
        role: string;
        customerGroup: CustomerGroup;
        nationalId: string | null;
        economicCode: string | null;
        phone: string | null;
      }>;
      items: Array<{
        sku: string;
        name: string;
        barcode: string | null;
        primaryUnit: string;
        secondaryUnit: string | null;
        unitRatio: string | null;
      }>;
      openingLines: Array<{
        accountCode: string;
        floatingDetailCode: string | null;
        debitMinor: string;
        creditMinor: string;
        description: string | null;
      }>;
      cheques: Array<{
        chequeNumber: string;
        sayadNumber: string;
        bankName: string | null;
        direction: string;
        amountMinor: string;
        issueDate: string;
        dueDate: string;
        partyName: string;
        partyCode: string | null;
        receiverNationalId: string | null;
        spentToName: string | null;
        spentToCode: string | null;
        spentToNationalId: string | null;
        status: string;
        description: string | null;
      }>;
      totals: {
        openingDebitMinor: bigint;
        openingCreditMinor: bigint;
        chequesAmountMinor: bigint;
      };
    },
  ): string {
    const canonicalPayload = JSON.stringify({
      tenantId,
      openingDate: data.openingDate,
      customerGroup: data.customerGroup,
      accounts: [...data.accounts].sort((a, b) => a.code.localeCompare(b.code)),
      parties: [...data.parties].sort((a, b) => a.code.localeCompare(b.code)),
      items: [...data.items].sort((a, b) => a.sku.localeCompare(b.sku)),
      openingLines: [...data.openingLines].sort((a, b) =>
        a.accountCode === b.accountCode
          ? (a.floatingDetailCode ?? '').localeCompare(b.floatingDetailCode ?? '')
          : a.accountCode.localeCompare(b.accountCode),
      ),
      cheques: [...data.cheques].sort((a, b) =>
        (a.sayadNumber || `${a.bankName ?? ''}:${a.chequeNumber}`).localeCompare(
          b.sayadNumber || `${b.bankName ?? ''}:${b.chequeNumber}`,
        ),
      ),
      totals: {
        openingDebitMinor: data.totals.openingDebitMinor.toString(),
        openingCreditMinor: data.totals.openingCreditMinor.toString(),
        varianceMinor: (
          data.totals.openingDebitMinor - data.totals.openingCreditMinor
        ).toString(),
        chequesAmountMinor: data.totals.chequesAmountMinor.toString(),
      },
    });

    return crypto.createHash('sha256').update(canonicalPayload).digest('hex');
  }

  private computeCanonicalSha256(
    tenantId: string,
    data: {
      accounts: Array<{ code: string; name: string; level: number; parentCode: string | null }>;
      parties: Array<{ code: string; name: string; role: string; nationalId: string | null }>;
      items: Array<{ sku: string; name: string; barcode: string | null; primaryUnit: string }>;
      openingLines: Array<{
        accountCode: string;
        floatingDetailCode: string | null;
        debitMinor: string;
        creditMinor: string;
      }>;
      cheques: Array<{
        chequeNumber: string;
        sayadNumber: string;
        bankName: string | null;
        direction: string;
        amountMinor: string;
        dueDate: string;
      }>;
      totals: {
        openingDebitMinor: bigint;
        openingCreditMinor: bigint;
        chequesAmountMinor: bigint;
      };
    },
  ): string {
    const canonicalPayload = JSON.stringify({
      tenantId,
      accounts: [...data.accounts].sort((a, b) => a.code.localeCompare(b.code)),
      parties: [...data.parties].sort((a, b) => a.code.localeCompare(b.code)),
      items: [...data.items].sort((a, b) => a.sku.localeCompare(b.sku)),
      openingLines: [...data.openingLines].sort((a, b) =>
        a.accountCode === b.accountCode
          ? (a.floatingDetailCode ?? '').localeCompare(b.floatingDetailCode ?? '')
          : a.accountCode.localeCompare(b.accountCode),
      ),
      cheques: [...data.cheques].sort((a, b) =>
        (a.sayadNumber || `${a.bankName ?? ''}:${a.chequeNumber}`).localeCompare(
          b.sayadNumber || `${b.bankName ?? ''}:${b.chequeNumber}`,
        ),
      ),
      totals: {
        openingDebitMinor: data.totals.openingDebitMinor.toString(),
        openingCreditMinor: data.totals.openingCreditMinor.toString(),
        varianceMinor: (
          data.totals.openingDebitMinor - data.totals.openingCreditMinor
        ).toString(),
        chequesAmountMinor: data.totals.chequesAmountMinor.toString(),
      },
    });

    return crypto.createHash('sha256').update(canonicalPayload).digest('hex');
  }
}
