/**
 * Gulf 2027 CountryPackExtensions and pure TypeScript preflight validators:
 * - UAE (AE): Peppol PINT AE 1.0 (`PINT_AE_UBL_2_1`, effective 2027-01-01, AED fils)
 * - Saudi Arabia (SA): ZATCA Phase 2 FATOORA Wave 25 (`ZATCA_FATOORA_UBL_2_1`, effective 2027-02-01, SAR halalas)
 *
 * Uses strict `bigint` minor-unit arithmetic (`modules/accounting/money.ts`),
 * Node built-in `node:crypto` only (zero copyleft/new npm dependencies), and fail-closed validation.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { formatCurrencyMinor, parseCurrencyMinor } from '../accounting/money';
import type { CostCenterHooks2027, FxValuationPolicy2027 } from './country-pack-2027-extensions';

export type GulfPackCode2027 = 'AE' | 'SA';
export type GulfChartOfAccountsStandard = 'IFRS_AE_STANDARD' | 'SOCPA_IFRS_SA_STANDARD';

export interface GulfArchivePolicy2027 {
  readonly regime: 'FTA_AE_STATUTORY' | 'ZATCA_SA_STATUTORY';
  readonly retentionYears: number;
  readonly realEstateRetentionYears?: number;
  readonly immutableAuditTrail: boolean;
}

export interface GulfEInvoicingPolicy2027 {
  readonly standard: 'PINT_AE_UBL_2_1' | 'ZATCA_FATOORA_UBL_2_1';
  readonly cancelWindowHours: number | null;
  readonly currencyCode: 'AED' | 'SAR';
  readonly currencyMinorDecimals: 2;
  readonly mandatoryBusinessTerms: readonly string[];
  readonly paymentRails: readonly string[];
}

export interface GulfCountryPackExtensions2027 {
  readonly packCode: GulfPackCode2027;
  readonly effectiveFrom: string;
  readonly currencyCode: 'AED' | 'SAR';
  readonly currencyMinorDecimals: 2;
  readonly chartOfAccounts: GulfChartOfAccountsStandard;
  readonly fxValuation: FxValuationPolicy2027;
  readonly costCenters: CostCenterHooks2027;
  readonly archivePolicy: GulfArchivePolicy2027;
  readonly eInvoicing: GulfEInvoicingPolicy2027;
  /** 10-point readiness checklist matching `CountryPackExtensions2027` architecture. */
  readonly tenPointChecklist: {
    readonly chartMapping: boolean;
    readonly fxImparityPolicy: boolean;
    readonly costCenterDimensions: boolean;
    readonly immutableArchive: boolean;
    readonly eInvoiceSchemaProfile: boolean;
    readonly cancellationOrReversalRule: boolean;
    readonly localPaymentRails: boolean;
    readonly bigintMinorUnitsOnly: boolean;
    readonly zeroCopyleftDependencies: boolean;
    readonly bitemporalEffectiveDate: boolean;
  };
}

export const AE_2027_EXTENSION: GulfCountryPackExtensions2027 = Object.freeze({
  packCode: 'AE',
  effectiveFrom: '2027-01-01',
  currencyCode: 'AED',
  currencyMinorDecimals: 2,
  chartOfAccounts: 'IFRS_AE_STANDARD',
  fxValuation: Object.freeze({
    standard: 'IFRS_IAS21',
    recognizeUnrealizedGains: true,
    dayOneAutoReversal: false,
    impairmentLowerOfCostOrMarket: false,
  }),
  costCenters: Object.freeze({
    primaryHook: 'KOST1',
    secondaryHook: 'KOST2',
    requiredForPosting: false,
  }),
  archivePolicy: Object.freeze({
    regime: 'FTA_AE_STATUTORY',
    retentionYears: 5,
    realEstateRetentionYears: 15,
    immutableAuditTrail: true,
  }),
  eInvoicing: Object.freeze({
    standard: 'PINT_AE_UBL_2_1',
    cancelWindowHours: null,
    currencyCode: 'AED',
    currencyMinorDecimals: 2,
    mandatoryBusinessTerms: Object.freeze([
      'BT-1',
      'BT-2',
      'BT-3',
      'BT-5',
      'BT-27',
      'BT-31',
      'BT-44',
      'BT-48',
      'BT-109',
      'BT-110',
      'BT-112',
    ]),
    paymentRails: Object.freeze(['UAEFTS', 'IPP_AANI', 'SWIFT_WIRE']),
  }),
  tenPointChecklist: Object.freeze({
    chartMapping: true,
    fxImparityPolicy: true,
    costCenterDimensions: true,
    immutableArchive: true,
    eInvoiceSchemaProfile: true,
    cancellationOrReversalRule: true,
    localPaymentRails: true,
    bigintMinorUnitsOnly: true,
    zeroCopyleftDependencies: true,
    bitemporalEffectiveDate: true,
  }),
});

export const SA_2027_EXTENSION: GulfCountryPackExtensions2027 = Object.freeze({
  packCode: 'SA',
  effectiveFrom: '2027-02-01',
  currencyCode: 'SAR',
  currencyMinorDecimals: 2,
  chartOfAccounts: 'SOCPA_IFRS_SA_STANDARD',
  fxValuation: Object.freeze({
    standard: 'IFRS_IAS21',
    recognizeUnrealizedGains: true,
    dayOneAutoReversal: false,
    impairmentLowerOfCostOrMarket: false,
  }),
  costCenters: Object.freeze({
    primaryHook: 'KOST1',
    secondaryHook: 'KOST2',
    requiredForPosting: false,
  }),
  archivePolicy: Object.freeze({
    regime: 'ZATCA_SA_STATUTORY',
    retentionYears: 6,
    immutableAuditTrail: true,
  }),
  eInvoicing: Object.freeze({
    standard: 'ZATCA_FATOORA_UBL_2_1',
    cancelWindowHours: null,
    currencyCode: 'SAR',
    currencyMinorDecimals: 2,
    mandatoryBusinessTerms: Object.freeze([
      'BT-1',
      'KSA-25',
      'BT-2',
      'BT-3',
      'BT-5',
      'BT-27',
      'BT-31',
      'BT-44',
      'BT-48',
      'BT-109',
      'BT-110',
      'BT-112',
      'KSA-13',
      'KSA-14',
    ]),
    paymentRails: Object.freeze(['SARIE', 'MADA', 'SADAD']),
  }),
  tenPointChecklist: Object.freeze({
    chartMapping: true,
    fxImparityPolicy: true,
    costCenterDimensions: true,
    immutableArchive: true,
    eInvoiceSchemaProfile: true,
    cancellationOrReversalRule: true,
    localPaymentRails: true,
    bigintMinorUnitsOnly: true,
    zeroCopyleftDependencies: true,
    bitemporalEffectiveDate: true,
  }),
});

export function isGulfTenPointChecklistComplete(ext: GulfCountryPackExtensions2027): boolean {
  const values = Object.values(ext.tenPointChecklist);
  return values.length === 10 && values.every((v) => v === true);
}

/**
 * Resolves statutory archive retention years (UAE real estate uses 15-year retention; default AE is 5 years; SA is 6 years).
 */
export function resolveGulfArchiveRetentionYears(
  ext: GulfCountryPackExtensions2027,
  options?: { isRealEstate?: boolean },
): number {
  if (options?.isRealEstate && ext.archivePolicy.realEstateRetentionYears !== undefined) {
    return ext.archivePolicy.realEstateRetentionYears;
  }
  return ext.archivePolicy.retentionYears;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const UAE_TRN_RE = /^\d{15}$/;
const SAUDI_VAT_RE = /^3\d{13}3$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isValidIsoCalendarDate(value: string | undefined): value is string {
  if (!value) {
    return false;
  }
  const match = ISO_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = BigInt(match[1]);
  const month = BigInt(match[2]);
  const day = BigInt(match[3]);
  if (month < 1n || month > 12n || day < 1n) {
    return false;
  }
  const isLeap = (year % 4n === 0n && year % 100n !== 0n) || year % 400n === 0n;
  const maxDaysByMonth: readonly bigint[] = [
    31n,
    isLeap ? 29n : 28n,
    31n,
    30n,
    31n,
    30n,
    31n,
    31n,
    30n,
    31n,
    30n,
    31n,
  ];
  const maxDay = maxDaysByMonth[Number(month - 1n)]; // money-ok: calendar month index 0..11
  return day <= maxDay;
}

function isValidIsoUtcTimestamp(value: string | undefined): value is string {
  if (!value || !ISO_UTC_TIMESTAMP_RE.test(value)) {
    return false;
  }
  const datePart = value.slice(0, 10);
  if (!isValidIsoCalendarDate(datePart)) {
    return false;
  }
  const hour = Number(value.slice(11, 13)); // money-ok: clock hour
  const minute = Number(value.slice(14, 16)); // money-ok: clock minute
  const second = Number(value.slice(17, 19)); // money-ok: clock second
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

/** Validates a 15-digit UAE Federal Tax Authority TRN (fail closed). */
export function isValidUaeTrn(trn: string | undefined): boolean {
  return typeof trn === 'string' && UAE_TRN_RE.test(trn);
}

/** Validates a 15-digit Saudi ZATCA VAT registration number starting and ending with `'3'` (fail closed). */
export function isValidSaudiVatNumber(vatNumber: string | undefined): boolean {
  return typeof vatNumber === 'string' && SAUDI_VAT_RE.test(vatNumber);
}

/**
 * Pure `bigint` minor-unit VAT computation using half-up integer rounding:
 * `(netMinor * rateBps + 5000n) / 10000n`.
 */
export function computeVatMinorHalfUp(netMinor: bigint, rateBps: bigint): bigint {
  if (netMinor < 0n || rateBps < 0n) {
    throw new RangeError('netMinor and rateBps must be non-negative bigints.');
  }
  return (netMinor * rateBps + 5000n) / 10000n;
}

// ---------------------------------------------------------------------------
// UAE PINT AE 1.0 Preflight Validator (Effective 2027-01-01)
// ---------------------------------------------------------------------------

export type PintAeTaxCategory = 'STANDARD_5' | 'ZERO_RATED' | 'REVERSE_CHARGE';

const PINT_AE_RATE_BPS: Readonly<Record<PintAeTaxCategory, bigint>> = Object.freeze({
  STANDARD_5: 500n,
  ZERO_RATED: 0n,
  REVERSE_CHARGE: 0n,
});

export interface PintAeInvoiceLineInput {
  lineId: string;
  description: string;
  netMinor: bigint;
  taxCategory: PintAeTaxCategory;
  vatMinor?: bigint;
}

export interface PintAeInvoiceInput {
  invoiceId?: string;
  issueDate?: string;
  invoiceTypeCode?: string;
  currencyCode?: string;
  sellerName?: string;
  sellerTrn?: string;
  buyerName?: string;
  buyerTrn?: string;
  paymentMeansCode?: string;
  costCenterCode?: string;
  lines?: readonly PintAeInvoiceLineInput[];
  netTotalMinor?: bigint;
  vatTotalMinor?: bigint;
  grossTotalMinor?: bigint;
}

export interface GulfPreflightViolation {
  code: string;
  field: string;
  message: string;
}

export interface PintAePreflightResult {
  valid: boolean;
  violations: GulfPreflightViolation[];
  computedNetMinor?: bigint;
  computedVatMinor?: bigint;
  computedGrossMinor?: bigint;
}

function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

interface GenericInvoiceLine<TCat extends string> {
  lineId: string;
  description: string;
  netMinor: bigint;
  taxCategory: TCat;
  vatMinor?: bigint;
}

interface LineAndTotalsValidationInput<TCat extends string> {
  prefix: string;
  lines: readonly GenericInvoiceLine<TCat>[] | undefined;
  rateBpsByCategory: Readonly<Record<TCat, bigint>>;
  netTotalMinor: bigint | undefined;
  vatTotalMinor: bigint | undefined;
  grossTotalMinor: bigint | undefined;
  vatMismatchLabel: string;
}

function validateInvoiceLinesAndTotals<TCat extends string>(
  params: LineAndTotalsValidationInput<TCat>,
  violations: GulfPreflightViolation[],
): { computedNetMinor?: bigint; computedVatMinor?: bigint; computedGrossMinor?: bigint } {
  const { prefix, lines, rateBpsByCategory, netTotalMinor, vatTotalMinor, grossTotalMinor, vatMismatchLabel } = params;
  if (!Array.isArray(lines) || lines.length === 0) {
    violations.push({
      code: `${prefix}-LINES`,
      field: 'lines',
      message: 'At least one invoice line is required.',
    });
    return {};
  }

  let computedNetMinor = 0n;
  const categoryNetMinor = new Map<TCat, bigint>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!isNonEmptyString(line.lineId)) {
      violations.push({ code: `${prefix}-LINE-ID`, field: `lines[${i}].lineId`, message: 'Line ID is required.' });
    }
    if (!isNonEmptyString(line.description)) {
      violations.push({ code: `${prefix}-LINE-DESC`, field: `lines[${i}].description`, message: 'Line description is required.' });
    }
    if (typeof line.netMinor !== 'bigint' || line.netMinor < 0n) {
      violations.push({
        code: `${prefix}-LINE-NET`,
        field: `lines[${i}].netMinor`,
        message: 'Line net amount must be a non-negative bigint minor unit.',
      });
      continue;
    }
    const rateMap: Readonly<Record<string, bigint>> = rateBpsByCategory;
    const rateBps = Object.prototype.hasOwnProperty.call(rateMap, line.taxCategory)
      ? rateMap[line.taxCategory]
      : undefined;
    if (rateBps === undefined) {
      violations.push({
        code: `${prefix}-LINE-CAT`,
        field: `lines[${i}].taxCategory`,
        message: `Unsupported tax category: ${String(line.taxCategory)}.`,
      });
      continue;
    }
    if (line.vatMinor !== undefined) {
      const expectedLineVat = computeVatMinorHalfUp(line.netMinor, rateBps);
      if (line.vatMinor !== expectedLineVat) {
        violations.push({
          code: `${prefix}-LINE-VAT`,
          field: `lines[${i}].vatMinor`,
          message: `Line VAT ${line.vatMinor}n does not match expected ${expectedLineVat}n.`,
        });
      }
    }
    computedNetMinor += line.netMinor;
    categoryNetMinor.set(line.taxCategory, (categoryNetMinor.get(line.taxCategory) ?? 0n) + line.netMinor);
  }

  let computedVatMinor = 0n;
  for (const [category, catNetMinor] of categoryNetMinor.entries()) {
    computedVatMinor += computeVatMinorHalfUp(catNetMinor, rateBpsByCategory[category]);
  }
  const computedGrossMinor = computedNetMinor + computedVatMinor;

  if (
    typeof netTotalMinor !== 'bigint' ||
    typeof vatTotalMinor !== 'bigint' ||
    typeof grossTotalMinor !== 'bigint'
  ) {
    violations.push({
      code: `${prefix}-TOTALS-TYPE`,
      field: 'netTotalMinor',
      message: 'Invoice totals must be provided as bigint minor units.',
    });
  } else {
    if (netTotalMinor < 0n || vatTotalMinor < 0n || grossTotalMinor < 0n) {
      violations.push({
        code: `${prefix}-TOTALS-SIGN`,
        field: 'netTotalMinor',
        message: 'Invoice minor-unit totals cannot be negative.',
      });
    }
    if (netTotalMinor !== computedNetMinor) {
      violations.push({
        code: `${prefix}-NET-SUM`,
        field: 'netTotalMinor',
        message: `netTotalMinor (${netTotalMinor}n) does not match line-item sum (${computedNetMinor}n).`,
      });
    }
    if (vatTotalMinor !== computedVatMinor) {
      violations.push({
        code: `${prefix}-VAT-MISMATCH`,
        field: 'vatTotalMinor',
        message: `vatTotalMinor (${vatTotalMinor}n) does not match ${vatMismatchLabel} (${computedVatMinor}n).`,
      });
    }
    if (netTotalMinor + vatTotalMinor !== grossTotalMinor) {
      violations.push({
        code: `${prefix}-GROSS-MISMATCH`,
        field: 'grossTotalMinor',
        message: 'grossTotalMinor must equal netTotalMinor + vatTotalMinor.',
      });
    }
  }

  return { computedNetMinor, computedVatMinor, computedGrossMinor };
}

/**
 * Pure TypeScript Peppol PINT AE 1.0 (`PINT_AE_UBL_2_1`) B2B preflight validator.
 * Checks mandatory Peppol PINT AE fields, 15-digit UAE seller/buyer TRNs, AED currency,
 * line-item `bigint` minor-unit sums, and 5% standard / 0% zero-rated / reverse-charge VAT.
 */
export function validatePintAeInvoicePreflight(input: PintAeInvoiceInput): PintAePreflightResult {
  const violations: GulfPreflightViolation[] = [];

  if (!isNonEmptyString(input.invoiceId)) {
    violations.push({ code: 'PINT-AE-BT-1', field: 'invoiceId', message: 'Missing Invoice identifier (BT-1).' });
  }
  if (!isValidIsoCalendarDate(input.issueDate)) {
    violations.push({ code: 'PINT-AE-BT-2', field: 'issueDate', message: 'Invalid or missing Issue date YYYY-MM-DD (BT-2).' });
  }
  if (!isNonEmptyString(input.invoiceTypeCode)) {
    violations.push({ code: 'PINT-AE-BT-3', field: 'invoiceTypeCode', message: 'Missing Invoice type code (BT-3).' });
  }
  if (input.currencyCode !== AE_2027_EXTENSION.currencyCode) {
    violations.push({
      code: 'PINT-AE-CURRENCY',
      field: 'currencyCode',
      message: `Currency mismatch: PINT AE requires ${AE_2027_EXTENSION.currencyCode}.`,
    });
  }
  if (!isNonEmptyString(input.sellerName)) {
    violations.push({ code: 'PINT-AE-BT-27', field: 'sellerName', message: 'Missing Seller name (BT-27).' });
  }
  if (!isValidUaeTrn(input.sellerTrn)) {
    violations.push({
      code: 'PINT-AE-SELLER-TRN',
      field: 'sellerTrn',
      message: 'Seller TRN must be a valid 15-digit UAE TRN (BT-31).',
    });
  }
  if (!isNonEmptyString(input.buyerName)) {
    violations.push({ code: 'PINT-AE-BT-44', field: 'buyerName', message: 'Missing Buyer name (BT-44).' });
  }
  if (!isValidUaeTrn(input.buyerTrn)) {
    violations.push({
      code: 'PINT-AE-BUYER-TRN',
      field: 'buyerTrn',
      message: 'Buyer TRN must be a valid 15-digit UAE TRN for B2B e-invoicing (BT-48).',
    });
  }

  const totals = validateInvoiceLinesAndTotals(
    {
      prefix: 'PINT-AE',
      lines: input.lines,
      rateBpsByCategory: PINT_AE_RATE_BPS,
      netTotalMinor: input.netTotalMinor,
      vatTotalMinor: input.vatTotalMinor,
      grossTotalMinor: input.grossTotalMinor,
      vatMismatchLabel: 'computed VAT',
    },
    violations,
  );

  return {
    valid: violations.length === 0,
    violations,
    ...totals,
  };
}

// ---------------------------------------------------------------------------
// Saudi ZATCA Phase 2 Wave 25: TLV QR, PIH Hash Chain & Preflight (Effective 2027-02-01)
// ---------------------------------------------------------------------------

export class ZatcaTlvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZatcaTlvError';
  }
}

export interface ZatcaTlvPayload {
  sellerName: string;
  sellerVatNumber: string;
  issueTimestampUtc: string;
  grossTotalMinor: bigint;
  vatTotalMinor: bigint;
}

export interface DecodedZatcaTlv {
  sellerName: string;
  sellerVatNumber: string;
  issueTimestampUtc: string;
  grossTotalDecimal: string;
  vatTotalDecimal: string;
  grossTotalMinor: bigint;
  vatTotalMinor: bigint;
  tags: Readonly<Record<number, string>>;
}

/** Encodes a single ZATCA TLV field enforcing single-byte tag `[1..255]` and UTF-8 byte length `[1..255]`. */
export function encodeZatcaTlvField(tag: number, value: string): Buffer {
  if (!Number.isInteger(tag) || tag < 1 || tag > 255) {
    throw new ZatcaTlvError(`TLV tag must be an integer in [1, 255], got ${tag}.`);
  }
  const valueBuf = Buffer.from(value, 'utf8');
  if (valueBuf.length === 0 || valueBuf.length > 255) {
    throw new ZatcaTlvError(
      `TLV tag ${tag} UTF-8 byte length must be between 1 and 255, got ${valueBuf.length}.`,
    );
  }
  const header = Buffer.from([tag, valueBuf.length]);
  return Buffer.concat([header, valueBuf]);
}

/**
 * Deterministic ZATCA Phase 1/2 TLV Base64 QR encoder for Tags 1..5:
 * 1: Seller Name (UTF-8), 2: VAT Number (15-digit `3...3`), 3: ISO-8601 UTC Timestamp,
 * 4: Invoice Total (decimal from `bigint` minor units), 5: VAT Total (decimal from `bigint` minor units).
 * Enforces single-byte tag and UTF-8 byte-length `<= 255`.
 */
export function encodeZatcaTlvBase64(payload: ZatcaTlvPayload): string {
  if (!isNonEmptyString(payload.sellerName)) {
    throw new ZatcaTlvError('Seller name (Tag 1) must be non-empty.');
  }
  if (!isValidSaudiVatNumber(payload.sellerVatNumber)) {
    throw new ZatcaTlvError('Seller VAT number (Tag 2) must be 15 digits starting and ending with "3".');
  }
  if (!isValidIsoUtcTimestamp(payload.issueTimestampUtc)) {
    throw new ZatcaTlvError('Issue timestamp (Tag 3) must be valid ISO-8601 UTC (e.g. 2027-02-01T12:00:00Z).');
  }
  if (typeof payload.grossTotalMinor !== 'bigint' || payload.grossTotalMinor < 0n) {
    throw new ZatcaTlvError('grossTotalMinor (Tag 4) must be a non-negative bigint.');
  }
  if (typeof payload.vatTotalMinor !== 'bigint' || payload.vatTotalMinor < 0n) {
    throw new ZatcaTlvError('vatTotalMinor (Tag 5) must be a non-negative bigint.');
  }

  const grossDecimal = formatCurrencyMinor(payload.grossTotalMinor, 'SAR');
  const vatDecimal = formatCurrencyMinor(payload.vatTotalMinor, 'SAR');

  const records = [
    encodeZatcaTlvField(1, payload.sellerName),
    encodeZatcaTlvField(2, payload.sellerVatNumber),
    encodeZatcaTlvField(3, payload.issueTimestampUtc),
    encodeZatcaTlvField(4, grossDecimal),
    encodeZatcaTlvField(5, vatDecimal),
  ];

  return Buffer.concat(records).toString('base64');
}

/**
 * Decodes and validates a ZATCA Base64 TLV QR payload (Tags 1..5), failing closed on
 * malformed Base64, truncated TLV frames, invalid UTF-8, duplicate/missing tags, or invalid money strings.
 */
export function decodeZatcaTlvBase64(base64Payload: string): DecodedZatcaTlv {
  if (
    typeof base64Payload !== 'string' ||
    base64Payload.length === 0 ||
    base64Payload.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(base64Payload)
  ) {
    throw new ZatcaTlvError('Malformed Base64 TLV payload.');
  }

  const buf = Buffer.from(base64Payload, 'base64');
  if (buf.toString('base64') !== base64Payload) {
    throw new ZatcaTlvError('Non-canonical Base64 TLV payload.');
  }

  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  const tags: Record<number, string> = {};
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 2 > buf.length) {
      throw new ZatcaTlvError('Truncated TLV tag/length header.');
    }
    const tag = buf[offset];
    const length = buf[offset + 1];
    offset += 2;

    if (tag < 1 || tag > 255) {
      throw new ZatcaTlvError(`Invalid TLV tag ${tag}.`);
    }
    if (length === 0 || length > 255) {
      throw new ZatcaTlvError(`Invalid TLV byte length ${length} for tag ${tag}.`);
    }
    if (offset + length > buf.length) {
      throw new ZatcaTlvError(`Truncated TLV value for tag ${tag}.`);
    }
    if (Object.prototype.hasOwnProperty.call(tags, tag)) {
      throw new ZatcaTlvError(`Duplicate TLV tag ${tag}.`);
    }

    const slice = buf.subarray(offset, offset + length);
    offset += length;

    try {
      tags[tag] = utf8Decoder.decode(slice);
    } catch {
      throw new ZatcaTlvError(`Invalid UTF-8 bytes in TLV tag ${tag}.`);
    }
  }

  for (const requiredTag of [1, 2, 3, 4, 5] as const) {
    if (!Object.prototype.hasOwnProperty.call(tags, requiredTag)) {
      throw new ZatcaTlvError(`Missing mandatory ZATCA TLV tag ${requiredTag}.`);
    }
  }

  if (!isValidSaudiVatNumber(tags[2])) {
    throw new ZatcaTlvError('Decoded Tag 2 VAT number is invalid.');
  }
  if (!isValidIsoUtcTimestamp(tags[3])) {
    throw new ZatcaTlvError('Decoded Tag 3 timestamp is invalid ISO-8601 UTC.');
  }

  const grossTotalMinor = parseCurrencyMinor(tags[4], 'SAR');
  const vatTotalMinor = parseCurrencyMinor(tags[5], 'SAR');

  return {
    sellerName: tags[1],
    sellerVatNumber: tags[2],
    issueTimestampUtc: tags[3],
    grossTotalDecimal: tags[4],
    vatTotalDecimal: tags[5],
    grossTotalMinor,
    vatTotalMinor,
    tags: Object.freeze(tags),
  };
}

/** ZATCA canonical genesis PIH = Base64(SHA-256("0")). */
export const ZATCA_GENESIS_PIH_BASE64: string = createHash('sha256')
  .update('0', 'utf8')
  .digest('base64');

/** Computes the deterministic Base64-encoded SHA-256 digest of a canonical ZATCA invoice payload. */
export function computeZatcaInvoiceHashBase64(canonicalPayload: string): string {
  if (!isNonEmptyString(canonicalPayload)) {
    throw new RangeError('canonicalPayload must be a non-empty string.');
  }
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('base64');
}

function parseSha256Base64Digest(value: string | undefined): Buffer | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(value)
  ) {
    return null;
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== 32 || buf.toString('base64') !== value) {
    return null;
  }
  return buf;
}

function equalSha256Base64(a: string | undefined, b: string | undefined): boolean {
  const bufA = parseSha256Base64Digest(a);
  const bufB = parseSha256Base64Digest(b);
  if (!bufA || !bufB) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface ZatcaHashChainEntry {
  invoiceId: string;
  canonicalPayload: string;
  previousInvoiceHash: string;
  invoiceHash: string;
}

export interface ZatcaHashChainResult {
  valid: boolean;
  verifiedCount: number;
  lastInvoiceHash: string | null;
  violations: GulfPreflightViolation[];
}

/**
 * Verifies an ordered ZATCA previous-invoice hash (`PIH`) chain using `node:crypto` SHA-256
 * and constant-time digest comparison.
 */
export function verifyZatcaHashChain(
  entries: readonly ZatcaHashChainEntry[],
  expectedInitialPih: string = ZATCA_GENESIS_PIH_BASE64,
): ZatcaHashChainResult {
  const violations: GulfPreflightViolation[] = [];

  if (!parseSha256Base64Digest(expectedInitialPih)) {
    violations.push({
      code: 'ZATCA-PIH-INITIAL',
      field: 'expectedInitialPih',
      message: 'Initial PIH must be a valid Base64-encoded 32-byte SHA-256 digest.',
    });
    return { valid: false, verifiedCount: 0, lastInvoiceHash: null, violations };
  }

  if (!Array.isArray(entries) || entries.length === 0) {
    violations.push({
      code: 'ZATCA-PIH-EMPTY',
      field: 'entries',
      message: 'ZATCA hash chain must contain at least one invoice entry.',
    });
    return { valid: false, verifiedCount: 0, lastInvoiceHash: null, violations };
  }

  let expectedPrevHash = expectedInitialPih;
  let verifiedCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const beforeCount = violations.length;
    if (!isNonEmptyString(entry.invoiceId)) {
      violations.push({
        code: 'ZATCA-PIH-ID',
        field: `entries[${i}].invoiceId`,
        message: 'Invoice ID is required in hash chain entry.',
      });
    }
    if (!isNonEmptyString(entry.canonicalPayload)) {
      violations.push({
        code: 'ZATCA-PIH-PAYLOAD',
        field: `entries[${i}].canonicalPayload`,
        message: 'Canonical payload must be non-empty.',
      });
      expectedPrevHash = entry.invoiceHash;
      continue;
    }

    const computedHash = computeZatcaInvoiceHashBase64(entry.canonicalPayload);
    if (!equalSha256Base64(entry.invoiceHash, computedHash)) {
      violations.push({
        code: 'ZATCA-PIH-HASH-MISMATCH',
        field: `entries[${i}].invoiceHash`,
        message: `Invoice hash mismatch at index ${i} (${entry.invoiceId}).`,
      });
    }
    if (!equalSha256Base64(entry.previousInvoiceHash, expectedPrevHash)) {
      violations.push({
        code: 'ZATCA-PIH-CHAIN-BROKEN',
        field: `entries[${i}].previousInvoiceHash`,
        message: `Previous invoice hash (PIH) link broken at index ${i} (${entry.invoiceId}).`,
      });
    }

    if (violations.length === beforeCount) {
      verifiedCount += 1;
    }
    expectedPrevHash = entry.invoiceHash;
  }

  return {
    valid: violations.length === 0,
    verifiedCount,
    lastInvoiceHash: entries[entries.length - 1].invoiceHash,
    violations,
  };
}

export type ZatcaTaxCategory = 'STANDARD_15' | 'ZERO_RATED' | 'EXEMPT';

const ZATCA_RATE_BPS: Readonly<Record<ZatcaTaxCategory, bigint>> = Object.freeze({
  STANDARD_15: 1500n,
  ZERO_RATED: 0n,
  EXEMPT: 0n,
});

export interface ZatcaInvoiceLineInput {
  lineId: string;
  description: string;
  netMinor: bigint;
  taxCategory: ZatcaTaxCategory;
  vatMinor?: bigint;
}

export interface ZatcaWave25InvoiceInput {
  invoiceId?: string;
  issueTimestampUtc?: string;
  invoiceTypeCode?: string;
  currencyCode?: string;
  sellerName?: string;
  sellerVatNumber?: string;
  buyerName?: string;
  buyerVatNumber?: string;
  isSimplifiedB2C?: boolean;
  costCenterCode?: string;
  lines?: readonly ZatcaInvoiceLineInput[];
  netTotalMinor?: bigint;
  vatTotalMinor?: bigint;
  grossTotalMinor?: bigint;
  canonicalPayload?: string;
  previousInvoiceHash?: string;
  invoiceHash?: string;
  expectedPreviousInvoiceHash?: string;
}

export interface ZatcaWave25PreflightResult {
  valid: boolean;
  violations: GulfPreflightViolation[];
  computedNetMinor?: bigint;
  computedVatMinor?: bigint;
  computedGrossMinor?: bigint;
  qrTlvBase64?: string;
}

/**
 * Pure TypeScript Saudi ZATCA Phase 2 FATOORA Wave 25 (`ZATCA_FATOORA_UBL_2_1`) preflight validator.
 * Verifies 15-digit `'3...3'` VAT number, SAR currency, 15% VAT in pure `bigint` minor units,
 * SHA-256 `invoiceHash` + linked `previousInvoiceHash`, and returns deterministic TLV Base64 QR.
 */
export function validateZatcaWave25Preflight(
  input: ZatcaWave25InvoiceInput,
): ZatcaWave25PreflightResult {
  const violations: GulfPreflightViolation[] = [];

  if (!isNonEmptyString(input.invoiceId)) {
    violations.push({ code: 'ZATCA-BT-1', field: 'invoiceId', message: 'Missing Invoice identifier (BT-1).' });
  }
  if (!isValidIsoUtcTimestamp(input.issueTimestampUtc)) {
    violations.push({
      code: 'ZATCA-KSA-25',
      field: 'issueTimestampUtc',
      message: 'Invalid or missing ISO-8601 UTC timestamp.',
    });
  }
  if (!isNonEmptyString(input.invoiceTypeCode)) {
    violations.push({ code: 'ZATCA-BT-3', field: 'invoiceTypeCode', message: 'Missing Invoice type code (BT-3).' });
  }
  if (input.currencyCode !== SA_2027_EXTENSION.currencyCode) {
    violations.push({
      code: 'ZATCA-CURRENCY',
      field: 'currencyCode',
      message: `Currency mismatch: ZATCA requires ${SA_2027_EXTENSION.currencyCode}.`,
    });
  }
  if (!isNonEmptyString(input.sellerName)) {
    violations.push({ code: 'ZATCA-BT-27', field: 'sellerName', message: 'Missing Seller name (BT-27).' });
  }
  if (!isValidSaudiVatNumber(input.sellerVatNumber)) {
    violations.push({
      code: 'ZATCA-SELLER-VAT',
      field: 'sellerVatNumber',
      message: 'Seller VAT number must be 15 digits starting and ending with "3".',
    });
  }
  if (!isNonEmptyString(input.buyerName)) {
    violations.push({ code: 'ZATCA-BT-44', field: 'buyerName', message: 'Missing Buyer name (BT-44).' });
  }
  if (!input.isSimplifiedB2C && !isValidSaudiVatNumber(input.buyerVatNumber)) {
    violations.push({
      code: 'ZATCA-BUYER-VAT',
      field: 'buyerVatNumber',
      message: 'Standard B2B ZATCA invoice requires a valid 15-digit buyer VAT number ("3...3").',
    });
  } else if (input.buyerVatNumber !== undefined && !isValidSaudiVatNumber(input.buyerVatNumber)) {
    violations.push({
      code: 'ZATCA-BUYER-VAT',
      field: 'buyerVatNumber',
      message: 'Buyer VAT number must be 15 digits starting and ending with "3" when provided.',
    });
  }

  // Cryptographic payload hash + PIH linkage
  if (!isNonEmptyString(input.canonicalPayload)) {
    violations.push({
      code: 'ZATCA-PAYLOAD',
      field: 'canonicalPayload',
      message: 'Canonical XML/UBL payload is required for SHA-256 verification.',
    });
  } else {
    const expectedDigest = computeZatcaInvoiceHashBase64(input.canonicalPayload);
    if (!equalSha256Base64(input.invoiceHash, expectedDigest)) {
      violations.push({
        code: 'ZATCA-INVOICE-HASH',
        field: 'invoiceHash',
        message: 'invoiceHash does not match SHA-256 digest of canonicalPayload.',
      });
    }
  }

  if (!parseSha256Base64Digest(input.previousInvoiceHash)) {
    violations.push({
      code: 'ZATCA-PIH-FORMAT',
      field: 'previousInvoiceHash',
      message: 'previousInvoiceHash (PIH) must be a valid Base64-encoded 32-byte SHA-256 digest.',
    });
  } else if (
    input.invoiceHash &&
    equalSha256Base64(input.previousInvoiceHash, input.invoiceHash)
  ) {
    violations.push({
      code: 'ZATCA-PIH-SELF',
      field: 'previousInvoiceHash',
      message: 'previousInvoiceHash cannot equal the current invoiceHash.',
    });
  }

  if (input.expectedPreviousInvoiceHash !== undefined) {
    if (!equalSha256Base64(input.previousInvoiceHash, input.expectedPreviousInvoiceHash)) {
      violations.push({
        code: 'ZATCA-PIH-MISMATCH',
        field: 'previousInvoiceHash',
        message: 'previousInvoiceHash does not match the expected prior invoice hash in the chain.',
      });
    }
  }

  const totals = validateInvoiceLinesAndTotals(
    {
      prefix: 'ZATCA',
      lines: input.lines,
      rateBpsByCategory: ZATCA_RATE_BPS,
      netTotalMinor: input.netTotalMinor,
      vatTotalMinor: input.vatTotalMinor,
      grossTotalMinor: input.grossTotalMinor,
      vatMismatchLabel: 'computed 15% VAT',
    },
    violations,
  );

  let qrTlvBase64: string | undefined;
  if (violations.length === 0) {
    try {
      qrTlvBase64 = encodeZatcaTlvBase64({
        sellerName: input.sellerName!,
        sellerVatNumber: input.sellerVatNumber!,
        issueTimestampUtc: input.issueTimestampUtc!,
        grossTotalMinor: input.grossTotalMinor!,
        vatTotalMinor: input.vatTotalMinor!,
      });
    } catch (err) {
      violations.push({
        code: 'ZATCA-TLV-ENCODE',
        field: 'sellerName',
        message: err instanceof Error ? err.message : 'Failed to encode ZATCA TLV QR.',
      });
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    ...totals,
    qrTlvBase64,
  };
}
