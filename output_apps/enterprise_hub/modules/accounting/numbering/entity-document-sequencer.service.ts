import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import {
  AllocatedDocumentNumber,
  ContinuityVerificationOptions,
  DEFAULT_SEQUENCE_PADDING,
  DEFAULT_SERIES_PREFIXES,
  DocumentBalanceLine,
  DuplicateSequenceAnomaly,
  ENTITY_DOCUMENT_CLASSES,
  ENTITY_DOCUMENT_COUNTER_PORT,
  EntityDocumentClass,
  EntityDocumentCounterPort,
  EntitySequenceKey,
  FormatMismatchAnomaly,
  GaplessContinuityReport,
  InvalidSequenceAnomaly,
  LateAssignmentRequest,
  MAX_SEQUENCE_PADDING,
  MIN_SEQUENCE_PADDING,
  MissingSequenceRange,
  NormalizedEntitySequenceKey,
  OutOfOrderDateAnomaly,
  SequenceAuditEntry,
  SeriesContinuityReport,
} from './entity-document-sequencer.types';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPANY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const SERIES_PREFIX_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,15}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DOCUMENT_CLASS_SET = new Set<string>(ENTITY_DOCUMENT_CLASSES);
const MIN_FISCAL_YEAR = 1300;
const MAX_FISCAL_YEAR = 9999;
const MAX_IDEMPOTENCY_LEN = 128;

export function validateSequencePadding(padding?: number): number {
  const value = padding ?? DEFAULT_SEQUENCE_PADDING;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_SEQUENCE_PADDING ||
    value > MAX_SEQUENCE_PADDING
  ) {
    throw new BadRequestException(
      `Invalid sequence padding "${String(padding)}": expected integer between ${MIN_SEQUENCE_PADDING} and ${MAX_SEQUENCE_PADDING}.`,
    );
  }
  return value;
}

export function normalizeSequenceKey(
  raw: EntitySequenceKey,
): NormalizedEntitySequenceKey {
  if (!raw || typeof raw !== 'object') {
    throw new BadRequestException('Sequence key is required.');
  }

  const tenantId =
    typeof raw.tenantId === 'string' ? raw.tenantId.trim().toLowerCase() : '';
  if (!UUID_PATTERN.test(tenantId)) {
    throw new BadRequestException(
      'Sequence key requires a valid tenantId UUID.',
    );
  }

  const companyId =
    typeof raw.companyId === 'string' ? raw.companyId.trim() : '';
  if (!COMPANY_ID_PATTERN.test(companyId)) {
    throw new BadRequestException(
      'Sequence key requires a valid companyId (alphanumeric, ".", "_", "-").',
    );
  }

  const branchCode =
    typeof raw.branchCode === 'string'
      ? raw.branchCode.trim().toUpperCase()
      : '';
  if (!BRANCH_CODE_PATTERN.test(branchCode)) {
    throw new BadRequestException(
      'Sequence key requires a valid branchCode (alphanumeric, "_", "-").',
    );
  }

  const fiscalYear = raw.fiscalYear;
  if (
    typeof fiscalYear !== 'number' ||
    !Number.isInteger(fiscalYear) ||
    fiscalYear < MIN_FISCAL_YEAR ||
    fiscalYear > MAX_FISCAL_YEAR
  ) {
    throw new BadRequestException(
      `Sequence key requires an integer fiscalYear between ${MIN_FISCAL_YEAR} and ${MAX_FISCAL_YEAR}.`,
    );
  }

  if (
    typeof raw.documentClass !== 'string' ||
    !DOCUMENT_CLASS_SET.has(raw.documentClass)
  ) {
    throw new BadRequestException(
      `Unsupported documentClass "${String(raw.documentClass)}".`,
    );
  }
  const documentClass = raw.documentClass as EntityDocumentClass;

  const rawPrefix =
    raw.seriesPrefix !== undefined
      ? raw.seriesPrefix
      : DEFAULT_SERIES_PREFIXES[documentClass];
  const seriesPrefix =
    typeof rawPrefix === 'string' ? rawPrefix.trim().toUpperCase() : '';
  if (!SERIES_PREFIX_PATTERN.test(seriesPrefix)) {
    throw new BadRequestException(
      'Sequence key requires a valid seriesPrefix (1-16 chars, alphanumeric, "_", "-").',
    );
  }

  const seriesId = [
    tenantId,
    companyId,
    branchCode,
    String(fiscalYear),
    documentClass,
    seriesPrefix,
  ].join('|');

  return {
    tenantId,
    companyId,
    branchCode,
    fiscalYear,
    documentClass,
    seriesPrefix,
    seriesId,
  };
}

/**
 * Validates an ISO `YYYY-MM-DD` date string (supports both Gregorian years >= 1600
 * with exact UTC round-trip checking and Solar Hijri years 1300..1599).
 */
export function assertStrictIsoDate(dateStr: string): string {
  if (typeof dateStr !== 'string') {
    throw new BadRequestException('Document date must be a YYYY-MM-DD string.');
  }
  const trimmed = dateStr.trim();
  const match = ISO_DATE_PATTERN.exec(trimmed);
  if (!match) {
    throw new BadRequestException(
      `Invalid documentDate "${dateStr}": expected YYYY-MM-DD.`,
    );
  }
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (year < MIN_FISCAL_YEAR || year > MAX_FISCAL_YEAR) {
    throw new BadRequestException(
      `Invalid documentDate year "${year}": expected ${MIN_FISCAL_YEAR}-${MAX_FISCAL_YEAR}.`,
    );
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new BadRequestException(`Invalid calendar date "${trimmed}".`);
  }

  if (year >= 1600) {
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day
    ) {
      throw new BadRequestException(`Invalid Gregorian calendar date "${trimmed}".`);
    }
  } else {
    // Solar Hijri month lengths: 1..6 => 31 days, 7..11 => 30 days, 12 => up to 30 days.
    const maxDay = month <= 6 ? 31 : 30;
    if (day > maxDay) {
      throw new BadRequestException(`Invalid Solar Hijri calendar date "${trimmed}".`);
    }
  }

  return trimmed;
}

/**
 * Formats a statutory document number deterministically as
 * `{seriesPrefix}-{fiscalYear}-{paddedSeq}` using pure bigint string formatting.
 */
export function formatStatutoryDocumentNumber(
  seriesPrefix: string,
  fiscalYear: number,
  sequenceNumber: bigint,
  padding: number = DEFAULT_SEQUENCE_PADDING,
): string {
  const validPadding = validateSequencePadding(padding);
  if (typeof sequenceNumber !== 'bigint' || sequenceNumber < 1n) {
    throw new BadRequestException(
      'Sequence number must be a positive bigint (>= 1n).',
    );
  }
  const paddedSeq = sequenceNumber.toString().padStart(validPadding, '0');
  return `${seriesPrefix}-${fiscalYear}-${paddedSeq}`;
}

/**
 * Pre-commit double-entry balance validation in pure bigint minor units.
 * Runs BEFORE acquiring the counter row lock so unbalanced payloads never
 * burn a statutory sequence number.
 */
export function assertBalancedMinorLines(
  lines: readonly DocumentBalanceLine[],
  allowZeroTotal = false,
): { totalDebitMinor: bigint; totalCreditMinor: bigint } {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new BadRequestException(
      'Balance validation failed: at least one line is required.',
    );
  }

  let totalDebitMinor = 0n;
  let totalCreditMinor = 0n;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || typeof line !== 'object') {
      throw new BadRequestException(`Line ${i} is invalid.`);
    }
    if (typeof line.debitMinor !== 'bigint' || typeof line.creditMinor !== 'bigint') {
      throw new BadRequestException(
        `Line ${i} must carry bigint minor units for debitMinor and creditMinor.`,
      );
    }
    if (line.debitMinor < 0n || line.creditMinor < 0n) {
      throw new BadRequestException(
        `Line ${i} cannot have negative debitMinor or creditMinor.`,
      );
    }
    if (line.debitMinor > 0n && line.creditMinor > 0n) {
      throw new BadRequestException(
        `Line ${i} cannot have both debitMinor and creditMinor greater than zero.`,
      );
    }
    totalDebitMinor += line.debitMinor;
    totalCreditMinor += line.creditMinor;
  }

  if (!allowZeroTotal && totalDebitMinor === 0n && totalCreditMinor === 0n) {
    throw new BadRequestException(
      'Balance validation failed: total debit and credit cannot both be zero.',
    );
  }

  if (totalDebitMinor !== totalCreditMinor) {
    const diffMinor = totalDebitMinor - totalCreditMinor;
    throw new BadRequestException(
      `Balance validation failed: debitMinor (${totalDebitMinor.toString()}) !== creditMinor (${totalCreditMinor.toString()}), delta=${diffMinor.toString()}.`,
    );
  }

  return { totalDebitMinor, totalCreditMinor };
}

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeIdempotencyPair(
  idempotencyKey?: string,
  requestFingerprint?: string,
): { idempotencyKey?: string; requestFingerprint?: string } {
  if (idempotencyKey === undefined && requestFingerprint === undefined) {
    return {};
  }
  if (idempotencyKey === undefined && requestFingerprint !== undefined) {
    throw new BadRequestException(
      'requestFingerprint requires a matching idempotencyKey.',
    );
  }
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!key || key.length > MAX_IDEMPOTENCY_LEN) {
    throw new BadRequestException(
      `Invalid idempotencyKey: expected non-empty string up to ${MAX_IDEMPOTENCY_LEN} characters.`,
    );
  }
  const fp =
    typeof requestFingerprint === 'string' ? requestFingerprint.trim() : '';
  if (!fp || fp.length > MAX_IDEMPOTENCY_LEN) {
    throw new BadRequestException(
      `idempotencyKey requires a non-empty requestFingerprint up to ${MAX_IDEMPOTENCY_LEN} characters.`,
    );
  }
  return { idempotencyKey: key, requestFingerprint: fp };
}

/**
 * Universal Late-Assignment Gapless Document Numbering Engine (R42 / Issue #1648).
 *
 * Guarantees:
 * - Covers all 9 statutory accounting & ERP document classes.
 * - Strict isolation by `(tenantId, companyId, branchCode, fiscalYear, documentClass, seriesPrefix)`.
 * - Enforces `TenantScope.within(tenantId, manager, ...)` on every counter call (fail-closed).
 * - Late assignment: validates keys, date, bigint balance, and caller's `preCommitValidate`
 *   BEFORE acquiring the row-level counter lock so failed validations never burn a number.
 * - Runs inside the caller's transaction so rolled-back persistence leaves zero gaps.
 * - Supports idempotency replay & HTTP 409 conflict on fingerprint mismatch before locking.
 */
@Injectable()
export class EntityDocumentSequencerService {
  constructor(
    private readonly scope: TenantScope,
    @Inject(ENTITY_DOCUMENT_COUNTER_PORT)
    private readonly counterPort: EntityDocumentCounterPort,
  ) {
    if (!scope || !counterPort) {
      throw new InternalServerErrorException(
        'EntityDocumentSequencerService requires TenantScope and EntityDocumentCounterPort.',
      );
    }
  }

  /**
   * Allocates the next gapless statutory document number using late assignment
   * inside `TenantScope.within(tenantId, manager, ...)`.
   */
  async assignNextNumber(
    manager: EntityManager | undefined,
    request: LateAssignmentRequest,
  ): Promise<AllocatedDocumentNumber> {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('Late assignment request is required.');
    }

    const key = normalizeSequenceKey(request.key);
    const documentDate = assertStrictIsoDate(request.documentDate);
    const padding = validateSequencePadding(request.padding);
    const { idempotencyKey, requestFingerprint } = normalizeIdempotencyPair(
      request.idempotencyKey,
      request.requestFingerprint,
    );

    // 1. Pure bigint balance validation BEFORE entering DB lock path.
    if (request.balanceLines !== undefined) {
      assertBalancedMinorLines(request.balanceLines, request.allowZeroTotal);
    }

    return this.scope.within(key.tenantId, manager, (tx) =>
      this.assignInTransaction(tx, key, documentDate, padding, idempotencyKey, requestFingerprint, request),
    );
  }

  /**
   * Executes late-assignment numbering and caller persistence in a single
   * `TenantScope.within(...)` transaction so any persistence failure rolls back
   * the counter increment with zero gaps.
   */
  async assignAndPersist<TResult>(
    manager: EntityManager | undefined,
    request: LateAssignmentRequest,
    persist: (
      tx: EntityManager,
      allocated: AllocatedDocumentNumber,
    ) => Promise<TResult>,
  ): Promise<{ allocated: AllocatedDocumentNumber; result: TResult }> {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('Late assignment request is required.');
    }

    const key = normalizeSequenceKey(request.key);
    const documentDate = assertStrictIsoDate(request.documentDate);
    const padding = validateSequencePadding(request.padding);
    const { idempotencyKey, requestFingerprint } = normalizeIdempotencyPair(
      request.idempotencyKey,
      request.requestFingerprint,
    );

    if (request.balanceLines !== undefined) {
      assertBalancedMinorLines(request.balanceLines, request.allowZeroTotal);
    }

    return this.scope.within(key.tenantId, manager, async (tx) => {
      const allocated = await this.assignInTransaction(
        tx,
        key,
        documentDate,
        padding,
        idempotencyKey,
        requestFingerprint,
        request,
      );
      const result = await persist(tx, allocated);
      return { allocated, result };
    });
  }

  private async assignInTransaction(
    tx: EntityManager,
    key: NormalizedEntitySequenceKey,
    documentDate: string,
    padding: number,
    idempotencyKey: string | undefined,
    requestFingerprint: string | undefined,
    request: LateAssignmentRequest,
  ): Promise<AllocatedDocumentNumber> {
    // 2. Caller pre-commit domain validation BEFORE acquiring counter lock.
    if (request.preCommitValidate) {
      await request.preCommitValidate(tx);
    }

    // 3. Idempotency check BEFORE acquiring counter lock (Lesson 18).
    if (idempotencyKey && requestFingerprint) {
      if (this.counterPort.acquireIdempotencyLock) {
        await this.counterPort.acquireIdempotencyLock(tx, key, idempotencyKey);
      }
      if (this.counterPort.findByIdempotencyKey) {
        const existing = await this.counterPort.findByIdempotencyKey(
          tx,
          key,
          idempotencyKey,
        );
        if (existing) {
          if (existing.requestFingerprint !== requestFingerprint) {
            throw new ConflictException(
              `Idempotency key "${idempotencyKey}" already used with a different request fingerprint in series ${key.seriesId}.`,
            );
          }
          return {
            key,
            sequenceNumber: existing.sequenceNumber,
            documentNumber: existing.documentNumber,
            documentDate: existing.documentDate,
            idempotencyKey,
            requestFingerprint,
            reused: true,
          };
        }
      }
    }

    // 4. Acquire row-level counter lock & increment strictly inside `tx`.
    const sequenceNumber = await this.counterPort.lockAndIncrement(tx, key);
    if (typeof sequenceNumber !== 'bigint' || sequenceNumber < 1n) {
      throw new InternalServerErrorException(
        `Counter port returned an invalid sequence number for series ${key.seriesId}.`,
      );
    }

    const documentNumber = formatStatutoryDocumentNumber(
      key.seriesPrefix,
      key.fiscalYear,
      sequenceNumber,
      padding,
    );

    // 5. Persist idempotency receipt inside the same transaction.
    if (
      idempotencyKey &&
      requestFingerprint &&
      this.counterPort.recordIdempotency
    ) {
      await this.counterPort.recordIdempotency(tx, {
        key,
        idempotencyKey,
        requestFingerprint,
        sequenceNumber,
        documentNumber,
        documentDate,
      });
    }

    return {
      key,
      sequenceNumber,
      documentNumber,
      documentDate,
      idempotencyKey,
      requestFingerprint,
      reused: false,
    };
  }

  /**
   * Audits gapless continuity, duplicate numbers, formatting consistency, and
   * chronological date ordering across one or more entity/document series.
   */
  verifyGaplessContinuity(
    entries: readonly SequenceAuditEntry[],
    options: ContinuityVerificationOptions = {},
  ): GaplessContinuityReport {
    const expectedStart = options.expectedStartSequence ?? 1n;
    if (typeof expectedStart !== 'bigint' || expectedStart < 1n) {
      throw new BadRequestException(
        'expectedStartSequence must be a positive bigint (>= 1n).',
      );
    }
    const defaultPadding = validateSequencePadding(options.padding);
    const checkDateOrder = options.checkDateOrder ?? true;
    const checkFormat = options.checkFormat ?? true;

    const grouped = new Map<
      string,
      {
        key: NormalizedEntitySequenceKey;
        items: Array<{
          sequenceNumber: bigint;
          documentNumber: string;
          documentDate: string;
          padding: number;
        }>;
      }
    >();

    for (const entry of entries) {
      const key = normalizeSequenceKey(entry.key);
      const documentDate = assertStrictIsoDate(entry.documentDate);
      const padding = validateSequencePadding(entry.padding ?? defaultPadding);
      let bucket = grouped.get(key.seriesId);
      if (!bucket) {
        bucket = { key, items: [] };
        grouped.set(key.seriesId, bucket);
      }
      bucket.items.push({
        sequenceNumber: entry.sequenceNumber,
        documentNumber: entry.documentNumber,
        documentDate,
        padding,
      });
    }

    const seriesReports: SeriesContinuityReport[] = [];
    const sortedSeriesIds = Array.from(grouped.keys()).sort();

    let totalMissingCount = 0n;
    let allGapless = true;
    let allChronological = true;
    let allValid = true;

    for (const seriesId of sortedSeriesIds) {
      const bucket = grouped.get(seriesId)!;
      const invalidSequences: InvalidSequenceAnomaly[] = [];
      const formatMismatches: FormatMismatchAnomaly[] = [];
      const validItems: typeof bucket.items = [];

      for (const item of bucket.items) {
        if (typeof item.sequenceNumber !== 'bigint') {
          invalidSequences.push({
            sequenceNumber: 0n,
            documentNumber: item.documentNumber,
            reason: 'Sequence number is not a bigint.',
          });
          continue;
        }
        if (item.sequenceNumber < 1n) {
          invalidSequences.push({
            sequenceNumber: item.sequenceNumber,
            documentNumber: item.documentNumber,
            reason: 'Sequence number must be >= 1n.',
          });
          continue;
        }
        validItems.push(item);

        if (checkFormat) {
          const expectedDocumentNumber = formatStatutoryDocumentNumber(
            bucket.key.seriesPrefix,
            bucket.key.fiscalYear,
            item.sequenceNumber,
            item.padding,
          );
          if (item.documentNumber !== expectedDocumentNumber) {
            formatMismatches.push({
              sequenceNumber: item.sequenceNumber,
              actualDocumentNumber: item.documentNumber,
              expectedDocumentNumber,
            });
          }
        }
      }

      validItems.sort((a, b) => {
        const seqCmp = compareBigInt(a.sequenceNumber, b.sequenceNumber);
        if (seqCmp !== 0) return seqCmp;
        const dateCmp = a.documentDate.localeCompare(b.documentDate);
        if (dateCmp !== 0) return dateCmp;
        return a.documentNumber.localeCompare(b.documentNumber);
      });

      const dupBuckets = new Map<bigint, string[]>();
      const uniqueOrdered: typeof validItems = [];
      for (const item of validItems) {
        const existingDocs = dupBuckets.get(item.sequenceNumber);
        if (existingDocs) {
          existingDocs.push(item.documentNumber);
        } else {
          dupBuckets.set(item.sequenceNumber, [item.documentNumber]);
          uniqueOrdered.push(item);
        }
      }

      const duplicateSequences: DuplicateSequenceAnomaly[] = [];
      for (const [sequenceNumber, documentNumbers] of dupBuckets.entries()) {
        if (documentNumbers.length > 1) {
          duplicateSequences.push({
            sequenceNumber,
            documentNumbers,
            count: documentNumbers.length,
          });
        }
      }

      const missingRanges: MissingSequenceRange[] = [];
      const outOfOrderDates: OutOfOrderDateAnomaly[] = [];
      let seriesMissingCount = 0n;

      if (uniqueOrdered.length > 0) {
        const first = uniqueOrdered[0];
        if (first.sequenceNumber > expectedStart) {
          const from = expectedStart;
          const to = first.sequenceNumber - 1n;
          const count = to - from + 1n;
          missingRanges.push({ from, to, count });
          seriesMissingCount += count;
        }

        for (let i = 1; i < uniqueOrdered.length; i += 1) {
          const prev = uniqueOrdered[i - 1];
          const curr = uniqueOrdered[i];

          if (curr.sequenceNumber > prev.sequenceNumber + 1n) {
            const from = prev.sequenceNumber + 1n;
            const to = curr.sequenceNumber - 1n;
            const count = to - from + 1n;
            missingRanges.push({ from, to, count });
            seriesMissingCount += count;
          }

          if (checkDateOrder && curr.documentDate < prev.documentDate) {
            outOfOrderDates.push({
              previousSequence: prev.sequenceNumber,
              currentSequence: curr.sequenceNumber,
              previousDocumentNumber: prev.documentNumber,
              currentDocumentNumber: curr.documentNumber,
              previousDate: prev.documentDate,
              currentDate: curr.documentDate,
            });
          }
        }
      }

      const minSequence =
        uniqueOrdered.length > 0 ? uniqueOrdered[0].sequenceNumber : null;
      const maxSequence =
        uniqueOrdered.length > 0
          ? uniqueOrdered[uniqueOrdered.length - 1].sequenceNumber
          : null;
      const isGapless =
        missingRanges.length === 0 &&
        duplicateSequences.length === 0 &&
        invalidSequences.length === 0;
      const isChronologicallyOrdered = outOfOrderDates.length === 0;
      const isValid =
        isGapless && isChronologicallyOrdered && formatMismatches.length === 0;

      totalMissingCount += seriesMissingCount;
      if (!isGapless) allGapless = false;
      if (!isChronologicallyOrdered) allChronological = false;
      if (!isValid) allValid = false;

      seriesReports.push({
        seriesId,
        key: bucket.key,
        entryCount: bucket.items.length,
        expectedStartSequence: expectedStart,
        minSequence,
        maxSequence,
        missingRanges,
        totalMissingCount: seriesMissingCount,
        duplicateSequences,
        invalidSequences,
        outOfOrderDates,
        formatMismatches,
        isGapless,
        isChronologicallyOrdered,
        isValid,
      });
    }

    return {
      totalEntries: entries.length,
      totalSeries: seriesReports.length,
      totalMissingCount,
      isGapless: allGapless,
      isChronologicallyOrdered: allChronological,
      isValid: allValid,
      seriesReports,
    };
  }
}
