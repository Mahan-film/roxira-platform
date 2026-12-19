/**
 * Oman (PINT OM UBL 2.1 / OMR 3-decimal baisa / OTA 10-year statutory archive)
 * country-pack extension and pre-flight validator built on the #1750 / 2027
 * country-pack foundation and pure `bigint` minor-unit arithmetic.
 *
 * Refs #1138: primary OTA PINT OM specification is not yet finalized; statutory
 * entries, VAT registration format, and baisa-gap tolerance remain effective-dated
 * config marked `verified: false` until the official OTA spec is published.
 */

import { formatCurrencyMinor, parseCurrencyMinor } from '../../accounting/money';
import { getCurrencyExponent } from '../currency-exponents';
import { getGulfPackConfig, resolveGulfEffectiveRule } from '../gulf/gulf-config';

export type OmVatCategoryCode = 'S' | 'Z' | 'E' | 'O';

export interface OmEInvoicingPolicy2027 {
  readonly standard: 'PINT_OM_UBL_2_1';
  readonly specStatus: 'DRAFT_PENDING_OTA_PUBLICATION' | 'VERIFIED';
  readonly cancelWindowHours: number | null;
  readonly baisaGapToleranceMinor: bigint;
  readonly baisaGapToleranceVerified: boolean;
  readonly mandatoryBusinessTerms: readonly string[];
  readonly paymentRails: readonly string[];
  readonly sourceUrl: string;
  readonly asOf: string;
}

export interface OmArchivePolicy2027 {
  readonly regime: 'OTA_OM_STATUTORY';
  readonly retentionYears: number;
  readonly immutableAuditTrail: boolean;
  readonly verified: boolean;
}

export interface OmCountryPackExtension2027 {
  readonly packCode: 'OM';
  readonly effectiveFrom: string;
  readonly currency: 'OMR';
  readonly currencyDecimals: 3;
  readonly minorUnitName: 'baisa';
  readonly minorUnitsPerMajor: 1000n;
  readonly chartOfAccounts: 'IFRS_OM_STANDARD';
  readonly fxValuation: {
    readonly standard: 'IFRS_IAS21';
    readonly recognizeUnrealizedGains: boolean;
    readonly dayOneAutoReversal: boolean;
    readonly impairmentLowerOfCostOrMarket: boolean;
  };
  readonly costCenters: {
    readonly primaryHook: string;
    readonly secondaryHook: string;
    readonly requiredForPosting: boolean;
  };
  readonly archivePolicy: OmArchivePolicy2027;
  readonly eInvoicing: OmEInvoicingPolicy2027;
  /** 10-point readiness checklist aligned with CountryPackExtensions2027. */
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

export interface OmVatRateRule {
  readonly code: 'standard' | 'zero_rated';
  readonly categoryCode: 'S' | 'Z';
  readonly rateBps: bigint;
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
  readonly sourceUrl: string;
  readonly asOf: string;
  readonly verified: boolean;
}

export interface PintOmInvoiceInput {
  /** BT-1: Invoice identifier */
  invoiceId?: string;
  /** BT-2: Issue date (ISO YYYY-MM-DD) */
  issueDate?: string;
  /** BT-3: Invoice type code (e.g. 380 commercial invoice, 381 credit note) */
  invoiceTypeCode?: string;
  /** BT-5: Currency code (ISO 4217; OMR has 3 minor-unit decimals / baisa) */
  currencyCode?: string;
  /** BT-27: Seller legal name */
  sellerName?: string;
  /** BT-31: Seller Oman Tax Authority VAT registration identifier */
  sellerTaxId?: string;
  /** BT-44: Buyer legal name */
  buyerName?: string;
  /** BT-48: Buyer VAT identifier (optional for B2C / unregistered buyer) */
  buyerTaxId?: string;
  /** BT-81: Payment means code (e.g. 30 credit transfer) */
  paymentMeansCode?: string;
  /** VAT category code ('S' standard, 'Z' zero-rated, 'E' exempt, 'O' out of scope) */
  vatCategoryCode?: OmVatCategoryCode;
  /** Optional explicit VAT rate in basis points (e.g. 500n for 5%, 0n for 0%) */
  vatRateBps?: bigint;
  /** BT-109: Net total in baisa (integer minor units, 1000n = 1.000 OMR) */
  netTotalBaisa?: bigint;
  /** BT-110: VAT total in baisa (integer minor units) */
  vatTotalBaisa?: bigint;
  /** BT-112: Gross total in baisa (integer minor units) */
  grossTotalBaisa?: bigint;
}

export interface PintOmValidationViolation {
  readonly code: string;
  readonly btRef: string;
  readonly message: string;
}

export interface PintOmValidationResult {
  readonly valid: boolean;
  readonly violations: readonly PintOmValidationViolation[];
  readonly formattedTotals?: {
    readonly net: string;
    readonly vat: string;
    readonly gross: string;
  };
}

export interface OmVatIdValidationResult {
  readonly valid: boolean;
  readonly normalized?: string;
  readonly reason?: string;
}

export interface PintOmPreFlightOptions {
  /**
   * Optional configured rounding gap tolerance in baisa (e.g. 1n = 0.001 OMR).
   * Defaults to 0n (strict exact equality) until OTA confirms tolerance rules.
   */
  readonly baisaGapToleranceMinor?: bigint;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OMAN_VAT_ID_RE = /^OM\d{10}$/;
const BPS_DENOMINATOR = 10_000n;
const BPS_HALF_UP = 5_000n;

export const OM_VAT_RATE_RULES: readonly OmVatRateRule[] = Object.freeze([
  {
    code: 'standard',
    categoryCode: 'S',
    rateBps: 500n,
    effectiveFrom: '2021-04-16',
    sourceUrl: 'https://taxoman.gov.om',
    asOf: '2026-11-21',
    verified: false,
  },
  {
    code: 'zero_rated',
    categoryCode: 'Z',
    rateBps: 0n,
    effectiveFrom: '2021-04-16',
    sourceUrl: 'https://taxoman.gov.om',
    asOf: '2026-11-21',
    verified: false,
  },
]);

export const OM_2027_EXTENSION: OmCountryPackExtension2027 = Object.freeze({
  packCode: 'OM',
  effectiveFrom: '2027-04-01',
  currency: 'OMR',
  currencyDecimals: 3,
  minorUnitName: 'baisa',
  minorUnitsPerMajor: 1000n,
  chartOfAccounts: 'IFRS_OM_STANDARD',
  fxValuation: Object.freeze({
    standard: 'IFRS_IAS21',
    recognizeUnrealizedGains: true,
    dayOneAutoReversal: false,
    impairmentLowerOfCostOrMarket: false,
  }),
  costCenters: Object.freeze({
    primaryHook: 'COST_CENTRE_1',
    secondaryHook: 'PROJECT_CODE',
    requiredForPosting: false,
  }),
  archivePolicy: Object.freeze({
    regime: 'OTA_OM_STATUTORY',
    retentionYears: 10,
    immutableAuditTrail: true,
    verified: false,
  }),
  eInvoicing: Object.freeze({
    standard: 'PINT_OM_UBL_2_1',
    specStatus: 'DRAFT_PENDING_OTA_PUBLICATION',
    cancelWindowHours: null,
    baisaGapToleranceMinor: 1n,
    baisaGapToleranceVerified: false,
    mandatoryBusinessTerms: Object.freeze([
      'BT-1',
      'BT-2',
      'BT-3',
      'BT-5',
      'BT-27',
      'BT-31',
      'BT-44',
      'BT-81',
      'BT-109',
      'BT-110',
      'BT-112',
    ]),
    paymentRails: Object.freeze(['BANK_TRANSFER', 'MPCLEAR', 'CARD']),
    sourceUrl: 'https://taxoman.gov.om',
    asOf: '2026-11-21',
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

export function isOmTenPointChecklistComplete(ext: OmCountryPackExtension2027): boolean {
  return Object.values(ext.tenPointChecklist).every((value) => value === true);
}

/**
 * Verifies that `OM_2027_EXTENSION` stays aligned with the shared ISO 4217
 * currency exponent table (3 decimals / baisa) and Gulf pack configuration.
 */
export function assertOmExtensionMatchesPackConfig(): void {
  const exponent = getCurrencyExponent(OM_2027_EXTENSION.currency);
  if (exponent !== OM_2027_EXTENSION.currencyDecimals) {
    throw new Error(
      `OMR exponent mismatch: ISO=${exponent}, extension=${OM_2027_EXTENSION.currencyDecimals}`,
    );
  }
  const gulfConfig = getGulfPackConfig('OM');
  if (gulfConfig.currency !== OM_2027_EXTENSION.currency) {
    throw new Error(
      `OM currency mismatch: gulf=${gulfConfig.currency}, extension=${OM_2027_EXTENSION.currency}`,
    );
  }
  if (gulfConfig.currencyDecimals !== OM_2027_EXTENSION.currencyDecimals) {
    throw new Error(
      `OM currencyDecimals mismatch: gulf=${gulfConfig.currencyDecimals}, extension=${OM_2027_EXTENSION.currencyDecimals}`,
    );
  }
  const retentionRule = resolveGulfEffectiveRule(
    'OM',
    'retention',
    'tax_records_default',
    OM_2027_EXTENSION.effectiveFrom,
  );
  if (!retentionRule || retentionRule.years !== OM_2027_EXTENSION.archivePolicy.retentionYears) {
    throw new Error('OM archivePolicy retentionYears diverges from gulf-packs.v1.json');
  }
}

/**
 * Resolves the effective-dated Oman VAT rate in basis points (`500n` = 5.00%, `0n` = 0.00%).
 * Returns `null` if no rule is effective on `asOfDate` (callers must fail closed).
 */
export function resolveOmVatRateBps(
  code: 'standard' | 'zero_rated',
  asOfDate: string,
): bigint | null {
  if (!ISO_DATE_RE.test(asOfDate)) {
    return null;
  }
  const matches = OM_VAT_RATE_RULES.filter(
    (rule) =>
      rule.code === code &&
      rule.effectiveFrom <= asOfDate &&
      (!rule.effectiveTo || asOfDate <= rule.effectiveTo),
  );
  if (matches.length === 0) {
    return null;
  }
  matches.sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  return matches[0].rateBps;
}

/**
 * Computes Oman VAT in baisa (`bigint` minor units) with exact half-up integer rounding:
 * `(netBaisa * rateBps + 5000n) / 10000n`. Zero floating-point math.
 */
export function computeOmVatBaisa(netBaisa: bigint, rateBps: bigint): bigint {
  if (netBaisa < 0n) {
    throw new RangeError('netBaisa must be a non-negative bigint.');
  }
  if (rateBps < 0n || rateBps > BPS_DENOMINATOR) {
    throw new RangeError('rateBps must be between 0n and 10000n.');
  }
  return (netBaisa * rateBps + BPS_HALF_UP) / BPS_DENOMINATOR;
}

/** Formats integer baisa as an exact 3-decimal OMR string (e.g. `1250n` -> `'1.250'`). */
export function formatOmrBaisa(baisa: bigint): string {
  return formatCurrencyMinor(baisa, OM_2027_EXTENSION.currency);
}

/** Parses an exact OMR decimal string (at most 3 decimal places) into integer baisa. */
export function parseOmrBaisa(decimalOmr: string): bigint {
  return parseCurrencyMinor(decimalOmr, OM_2027_EXTENSION.currency);
}

/**
 * Validates Oman Tax Authority (OTA) VAT registration identifier format (`OM` + 10 digits).
 * Note: marked pending official PINT OM publication (#1138); fails closed on malformed input.
 */
export function validateOmanVatId(rawVatId: string | undefined | null): OmVatIdValidationResult {
  if (typeof rawVatId !== 'string') {
    return { valid: false, reason: 'VAT identifier is required.' };
  }
  const normalized = rawVatId.trim().toUpperCase().replace(/\s+/g, '');
  if (normalized.length === 0) {
    return { valid: false, reason: 'VAT identifier cannot be empty.' };
  }
  if (!OMAN_VAT_ID_RE.test(normalized)) {
    return {
      valid: false,
      reason: 'Oman VAT identifier must match OM followed by 10 digits (e.g. OM1234567890).',
    };
  }
  return { valid: true, normalized };
}

function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}

/**
 * Pure TypeScript pre-flight validator for Oman PINT OM UBL 2.1 mandatory fields
 * and 3-decimal baisa arithmetic. Uses pure `bigint` math and fails closed on missing
 * mandatory terms or invalid totals.
 */
export function validatePintOmPreFlight(
  input: PintOmInvoiceInput,
  options: PintOmPreFlightOptions = {},
): PintOmValidationResult {
  const tolerance = options.baisaGapToleranceMinor ?? 0n;
  if (tolerance < 0n) {
    throw new RangeError('baisaGapToleranceMinor must be a non-negative bigint.');
  }

  const violations: PintOmValidationViolation[] = [];

  if (!input.invoiceId || input.invoiceId.trim().length === 0) {
    violations.push({ code: 'BR-1', btRef: 'BT-1', message: 'Missing mandatory Invoice identifier (BT-1).' });
  }
  if (!input.issueDate || !ISO_DATE_RE.test(input.issueDate)) {
    violations.push({ code: 'BR-2', btRef: 'BT-2', message: 'Invalid or missing Invoice issue date (BT-2).' });
  }
  if (!input.invoiceTypeCode || input.invoiceTypeCode.trim().length === 0) {
    violations.push({ code: 'BR-3', btRef: 'BT-3', message: 'Missing Invoice type code (BT-3).' });
  }
  if (!input.currencyCode || input.currencyCode.trim().toUpperCase() !== OM_2027_EXTENSION.currency) {
    violations.push({
      code: 'BR-OM-CUR',
      btRef: 'BT-5',
      message: 'Currency code (BT-5) must be OMR (3 decimal places / baisa) for PINT OM.',
    });
  }
  if (!input.sellerName || input.sellerName.trim().length === 0) {
    violations.push({ code: 'BR-6', btRef: 'BT-27', message: 'Missing Seller name (BT-27).' });
  }
  const sellerVatCheck = validateOmanVatId(input.sellerTaxId);
  if (!sellerVatCheck.valid) {
    violations.push({
      code: 'BR-OM-VAT-1',
      btRef: 'BT-31',
      message: sellerVatCheck.reason ?? 'Invalid Seller Oman VAT identifier (BT-31).',
    });
  }
  if (input.buyerTaxId !== undefined && input.buyerTaxId.trim().length > 0) {
    const buyerVatCheck = validateOmanVatId(input.buyerTaxId);
    if (!buyerVatCheck.valid) {
      violations.push({
        code: 'BR-OM-VAT-2',
        btRef: 'BT-48',
        message: buyerVatCheck.reason ?? 'Invalid Buyer Oman VAT identifier (BT-48).',
      });
    }
  }
  if (!input.buyerName || input.buyerName.trim().length === 0) {
    violations.push({ code: 'BR-7', btRef: 'BT-44', message: 'Missing Buyer name (BT-44).' });
  }
  if (!input.paymentMeansCode || input.paymentMeansCode.trim().length === 0) {
    violations.push({ code: 'BR-49', btRef: 'BT-81', message: 'Missing Payment means code (BT-81).' });
  }

  const net = input.netTotalBaisa;
  const vat = input.vatTotalBaisa;
  const gross = input.grossTotalBaisa;

  if (net === undefined || vat === undefined || gross === undefined) {
    violations.push({
      code: 'BR-CO-10',
      btRef: 'BT-109..BT-112',
      message: 'Net, VAT, and Gross totals must be provided as bigint baisa minor units.',
    });
    return { valid: false, violations };
  }

  if (net < 0n || vat < 0n || gross < 0n) {
    violations.push({
      code: 'BR-CO-10',
      btRef: 'BT-109..BT-112',
      message: 'Invoice baisa totals cannot be negative.',
    });
  } else {
    const expectedGross = net + vat;
    if (absDiffBigInt(expectedGross, gross) > tolerance) {
      violations.push({
        code: 'BR-CO-15',
        btRef: 'BT-112',
        message:
          tolerance > 0n
            ? `Gross total (BT-112) differs from net + vat by more than configured tolerance (${tolerance.toString()} baisa).`
            : 'Gross total (BT-112) must equal net total (BT-109) plus VAT total (BT-110) in baisa.',
      });
    }

    const effectiveRateBps = resolveEffectiveRateForInput(input);
    if (effectiveRateBps !== null) {
      if (effectiveRateBps < 0n || effectiveRateBps > BPS_DENOMINATOR) {
        violations.push({
          code: 'BR-OM-VAT-RATE',
          btRef: 'BT-119',
          message: 'VAT rate in basis points must be between 0 and 10000.',
        });
      } else {
        const expectedVat = computeOmVatBaisa(net, effectiveRateBps);
        if (absDiffBigInt(expectedVat, vat) > tolerance) {
          violations.push({
            code: 'BR-OM-VAT-CALC',
            btRef: 'BT-110',
            message: `VAT total (BT-110) expected ${formatOmrBaisa(expectedVat)} OMR at ${effectiveRateBps.toString()} bps, got ${formatOmrBaisa(vat)} OMR.`,
          });
        }
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    formattedTotals:
      net >= 0n && vat >= 0n && gross >= 0n
        ? {
            net: formatOmrBaisa(net),
            vat: formatOmrBaisa(vat),
            gross: formatOmrBaisa(gross),
          }
        : undefined,
  };
}

function resolveEffectiveRateForInput(input: PintOmInvoiceInput): bigint | null {
  if (input.vatRateBps !== undefined) {
    return input.vatRateBps;
  }
  if (!input.issueDate || !ISO_DATE_RE.test(input.issueDate)) {
    return null;
  }
  if (input.vatCategoryCode === 'S') {
    return resolveOmVatRateBps('standard', input.issueDate);
  }
  if (input.vatCategoryCode === 'Z' || input.vatCategoryCode === 'E' || input.vatCategoryCode === 'O') {
    return 0n;
  }
  return null;
}
