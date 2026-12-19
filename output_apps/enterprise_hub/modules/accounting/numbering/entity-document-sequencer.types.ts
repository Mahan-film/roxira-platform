import type { EntityManager } from 'typeorm';

/**
 * Statutory accounting & ERP document classes supported by the universal
 * late-assignment gapless numbering engine (R42 / Issue #1648).
 */
export const ENTITY_DOCUMENT_CLASSES = [
  'JOURNAL_VOUCHER',
  'SALES_INVOICE',
  'PURCHASE_INVOICE',
  'CREDIT_NOTE',
  'DEBIT_NOTE',
  'PAYMENT_RECEIPT',
  'GOODS_RECEIPT',
  'PAYROLL_RUN',
  'FIXED_ASSET_DISPOSAL',
] as const;

export type EntityDocumentClass = (typeof ENTITY_DOCUMENT_CLASSES)[number];

export const DEFAULT_SERIES_PREFIXES: Readonly<Record<EntityDocumentClass, string>> = {
  JOURNAL_VOUCHER: 'JV',
  SALES_INVOICE: 'SI',
  PURCHASE_INVOICE: 'PI',
  CREDIT_NOTE: 'CN',
  DEBIT_NOTE: 'DN',
  PAYMENT_RECEIPT: 'PR',
  GOODS_RECEIPT: 'GR',
  PAYROLL_RUN: 'PY',
  FIXED_ASSET_DISPOSAL: 'FA',
};

export const DEFAULT_SEQUENCE_PADDING = 6;
export const MIN_SEQUENCE_PADDING = 4;
export const MAX_SEQUENCE_PADDING = 12;

export const ENTITY_DOCUMENT_COUNTER_PORT = Symbol('ENTITY_DOCUMENT_COUNTER_PORT');

/**
 * Scoped counter identity separating tenant (RLS security boundary) from
 * legal entity (`companyId`), operating branch (`branchCode`), fiscal year,
 * document class, and statutory series prefix.
 */
export interface EntitySequenceKey {
  tenantId: string;
  companyId: string;
  branchCode: string;
  fiscalYear: number;
  documentClass: EntityDocumentClass;
  seriesPrefix?: string;
}

export interface NormalizedEntitySequenceKey {
  tenantId: string;
  companyId: string;
  branchCode: string;
  fiscalYear: number;
  documentClass: EntityDocumentClass;
  seriesPrefix: string;
  /** Collision-free canonical key combining every scope segment with `|`. */
  seriesId: string;
}

/**
 * Monetary balance line checked strictly in bigint minor units prior to
 * acquiring the row-level counter lock.
 */
export interface DocumentBalanceLine {
  accountCode?: string;
  debitMinor: bigint;
  creditMinor: bigint;
}

export interface LateAssignmentRequest {
  key: EntitySequenceKey;
  /** ISO calendar date (`YYYY-MM-DD`, Gregorian or Solar Hijri). */
  documentDate: string;
  /** Minimum zero-padded digit width for the sequence portion (default: 6). */
  padding?: number;
  /**
   * Optional debit/credit lines verified in pure bigint minor units BEFORE
   * acquiring the counter row lock.
   */
  balanceLines?: readonly DocumentBalanceLine[];
  /**
   * When `false` (default), a zero-sum balanceLines payload is rejected so
   * empty drafts cannot burn a statutory number.
   */
  allowZeroTotal?: boolean;
  /** Optional caller idempotency key (requires `requestFingerprint`). */
  idempotencyKey?: string;
  /** Canonical hash/fingerprint of the request body (required with `idempotencyKey`). */
  requestFingerprint?: string;
  /**
   * Caller-supplied domain validation hook executed inside TenantScope and
   * the caller's transaction STRICTLY BEFORE acquiring the counter row lock.
   */
  preCommitValidate?: (manager: EntityManager) => Promise<void> | void;
}

export interface AllocatedDocumentNumber {
  key: NormalizedEntitySequenceKey;
  sequenceNumber: bigint;
  documentNumber: string;
  documentDate: string;
  idempotencyKey?: string;
  requestFingerprint?: string;
  reused: boolean;
}

export interface ExistingSequenceAssignment {
  sequenceNumber: bigint;
  documentNumber: string;
  documentDate: string;
  requestFingerprint: string;
}

export interface SequenceIdempotencyRecord {
  key: NormalizedEntitySequenceKey;
  idempotencyKey: string;
  requestFingerprint: string;
  sequenceNumber: bigint;
  documentNumber: string;
  documentDate: string;
}

/**
 * Storage port executed strictly inside `TenantScope.within(...)` and the
 * caller's database transaction so lock acquisition, counter increment, and
 * document persistence commit or roll back atomically.
 *
 * A PostgreSQL implementation should back `lockAndIncrement` with a row-locked
 * upsert (`INSERT ... ON CONFLICT (...) DO UPDATE SET last_number = ... + 1
 * RETURNING last_number`) on a FORCE RLS tenant table.
 */
export interface EntityDocumentCounterPort {
  /**
   * Optional transaction-scoped lock acquired on `(seriesId, idempotencyKey)`
   * before checking for a prior assignment, preventing concurrent duplicates
   * from racing past `findByIdempotencyKey` and burning a number.
   */
  acquireIdempotencyLock?(
    manager: EntityManager,
    key: NormalizedEntitySequenceKey,
    idempotencyKey: string,
  ): Promise<void>;

  findByIdempotencyKey?(
    manager: EntityManager,
    key: NormalizedEntitySequenceKey,
    idempotencyKey: string,
  ): Promise<ExistingSequenceAssignment | null>;

  lockAndIncrement(
    manager: EntityManager,
    key: NormalizedEntitySequenceKey,
  ): Promise<bigint>;

  recordIdempotency?(
    manager: EntityManager,
    record: SequenceIdempotencyRecord,
  ): Promise<void>;
}

export interface SequenceAuditEntry {
  key: EntitySequenceKey;
  sequenceNumber: bigint;
  documentNumber: string;
  documentDate: string;
  padding?: number;
}

export interface MissingSequenceRange {
  from: bigint;
  to: bigint;
  count: bigint;
}

export interface DuplicateSequenceAnomaly {
  sequenceNumber: bigint;
  documentNumbers: string[];
  count: number;
}

export interface InvalidSequenceAnomaly {
  sequenceNumber: bigint;
  documentNumber: string;
  reason: string;
}

export interface OutOfOrderDateAnomaly {
  previousSequence: bigint;
  currentSequence: bigint;
  previousDocumentNumber: string;
  currentDocumentNumber: string;
  previousDate: string;
  currentDate: string;
}

export interface FormatMismatchAnomaly {
  sequenceNumber: bigint;
  actualDocumentNumber: string;
  expectedDocumentNumber: string;
}

export interface SeriesContinuityReport {
  seriesId: string;
  key: NormalizedEntitySequenceKey;
  entryCount: number;
  expectedStartSequence: bigint;
  minSequence: bigint | null;
  maxSequence: bigint | null;
  missingRanges: MissingSequenceRange[];
  totalMissingCount: bigint;
  duplicateSequences: DuplicateSequenceAnomaly[];
  invalidSequences: InvalidSequenceAnomaly[];
  outOfOrderDates: OutOfOrderDateAnomaly[];
  formatMismatches: FormatMismatchAnomaly[];
  isGapless: boolean;
  isChronologicallyOrdered: boolean;
  isValid: boolean;
}

export interface GaplessContinuityReport {
  totalEntries: number;
  totalSeries: number;
  totalMissingCount: bigint;
  isGapless: boolean;
  isChronologicallyOrdered: boolean;
  isValid: boolean;
  seriesReports: SeriesContinuityReport[];
}

export interface ContinuityVerificationOptions {
  /** First expected sequence number for each series (default: `1n`). */
  expectedStartSequence?: bigint;
  /** Default digit padding when checking document number formatting (default: `6`). */
  padding?: number;
  /** Whether to report out-of-order document dates (default: `true`). */
  checkDateOrder?: boolean;
  /** Whether to verify `{seriesPrefix}-{fiscalYear}-{paddedSeq}` formatting (default: `true`). */
  checkFormat?: boolean;
}
