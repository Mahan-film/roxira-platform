/**
 * Germany (Jan 2027 EN 16931 / XRechnung 3.0 / HGB §256a / GoBD) and
 * Malaysia (MyInvois UBL 2.1 / IFRS IAS 21 / DuitNow) CountryPackExtensions
 * wired onto the #1750 country-pack foundation using bigint minor-unit arithmetic.
 */

export type AccountingStandard2027 = 'HGB_256A' | 'IFRS_IAS21';
export type ChartOfAccountsStandard = 'SKR03' | 'SKR04' | 'IFRS_MY_STANDARD';

export interface FxValuationPolicy2027 {
  standard: AccountingStandard2027;
  recognizeUnrealizedGains: boolean;
  dayOneAutoReversal: boolean;
  impairmentLowerOfCostOrMarket: boolean;
}

export interface CostCenterHooks2027 {
  primaryHook: string;
  secondaryHook: string;
  requiredForPosting: boolean;
}

export interface ArchivePolicy2027 {
  regime: 'GoBD' | 'LHDN_MY_STATUTORY';
  retentionYears: number;
  immutableAuditTrail: boolean;
}

export interface EInvoicingPolicy2027 {
  standard: 'EN_16931_XRECHNUNG_3_0' | 'MYINVOIS_UBL_2_1';
  cancelWindowHours: number | null;
  mandatoryBusinessTerms: readonly string[];
  paymentRails: readonly string[];
}

export interface CountryPackExtensions2027 {
  packCode: 'DE' | 'MY';
  effectiveFrom: string;
  chartOfAccounts: ChartOfAccountsStandard;
  fxValuation: FxValuationPolicy2027;
  costCenters: CostCenterHooks2027;
  archivePolicy: ArchivePolicy2027;
  eInvoicing: EInvoicingPolicy2027;
  /** 10-point readiness checklist mapped deterministically for #1750 validation. */
  tenPointChecklist: {
    chartMapping: boolean;
    fxImparityPolicy: boolean;
    costCenterDimensions: boolean;
    immutableArchive: boolean;
    eInvoiceSchemaProfile: boolean;
    cancellationOrReversalRule: boolean;
    localPaymentRails: boolean;
    bigintMinorUnitsOnly: boolean;
    zeroCopyleftDependencies: boolean;
    bitemporalEffectiveDate: boolean;
  };
}

export interface XRechnungInvoiceInput {
  /** BT-1: Invoice identifier */
  invoiceId?: string;
  /** BT-2: Issue date (ISO YYYY-MM-DD) */
  issueDate?: string;
  /** BT-3: Invoice type code (e.g. 380 commercial invoice) */
  invoiceTypeCode?: string;
  /** BT-5: Currency code (ISO 4217, e.g. EUR) */
  currencyCode?: string;
  /** BT-27: Seller name */
  sellerName?: string;
  /** BT-31 / BT-32: Seller VAT or tax identifier */
  sellerTaxId?: string;
  /** BT-44: Buyer name */
  buyerName?: string;
  /** BT-81: Payment means code (e.g. 30 credit transfer, 58 SEPA) */
  paymentMeansCode?: string;
  /** BT-109 / BT-110 / BT-112 in integer minor units (e.g. euro-cents) */
  netTotalMinor?: bigint;
  vatTotalMinor?: bigint;
  grossTotalMinor?: bigint;
  /** BR-DE-15 / Leitweg-ID or buyer reference (BT-10) when required */
  buyerReference?: string;
  /** Optional cost center code (KOST1 / KOST2) */
  costCenterCode?: string;
}

export interface En16931ValidationResult {
  valid: boolean;
  violations: Array<{ code: string; btRef: string; message: string }>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Pure TypeScript pre-flight validator for EN 16931 / XRechnung 3.0 mandatory
 * business terms using exact `bigint` minor-unit arithmetic (zero floats, zero GPL/MPL libs).
 */
export function validateEn16931PreFlight(input: XRechnungInvoiceInput): En16931ValidationResult {
  const violations: Array<{ code: string; btRef: string; message: string }> = [];

  if (!input.invoiceId || input.invoiceId.trim().length === 0) {
    violations.push({ code: 'BR-1', btRef: 'BT-1', message: 'Missing mandatory Invoice identifier (BT-1).' });
  }
  if (!input.issueDate || !ISO_DATE_RE.test(input.issueDate)) {
    violations.push({ code: 'BR-2', btRef: 'BT-2', message: 'Invalid or missing Invoice issue date (BT-2).' });
  }
  if (!input.invoiceTypeCode || input.invoiceTypeCode.trim().length === 0) {
    violations.push({ code: 'BR-3', btRef: 'BT-3', message: 'Missing Invoice type code (BT-3).' });
  }
  if (!input.currencyCode || !/^[A-Z]{3}$/.test(input.currencyCode)) {
    violations.push({ code: 'BR-5', btRef: 'BT-5', message: 'Invalid currency code (BT-5).' });
  }
  if (!input.sellerName || input.sellerName.trim().length === 0) {
    violations.push({ code: 'BR-6', btRef: 'BT-27', message: 'Missing Seller name (BT-27).' });
  }
  if (!input.sellerTaxId || input.sellerTaxId.trim().length === 0) {
    violations.push({ code: 'BR-DE-1', btRef: 'BT-31', message: 'Missing Seller VAT/tax identifier (BT-31 / BR-DE-1).' });
  }
  if (!input.buyerName || input.buyerName.trim().length === 0) {
    violations.push({ code: 'BR-7', btRef: 'BT-44', message: 'Missing Buyer name (BT-44).' });
  }
  if (!input.paymentMeansCode || input.paymentMeansCode.trim().length === 0) {
    violations.push({ code: 'BR-49', btRef: 'BT-81', message: 'Missing Payment means code (BT-81).' });
  }

  const net = input.netTotalMinor;
  const vat = input.vatTotalMinor;
  const gross = input.grossTotalMinor;

  if (net === undefined || vat === undefined || gross === undefined) {
    violations.push({
      code: 'BR-CO-10',
      btRef: 'BT-109..BT-112',
      message: 'Net, VAT, and Gross totals must be provided as bigint minor units.',
    });
  } else {
    if (net < 0n || vat < 0n || gross < 0n) {
      violations.push({
        code: 'BR-CO-10',
        btRef: 'BT-109..BT-112',
        message: 'Invoice minor-unit totals cannot be negative.',
      });
    }
    if (net + vat !== gross) {
      violations.push({
        code: 'BR-CO-15',
        btRef: 'BT-112',
        message: 'Gross total (BT-112) must equal net total (BT-109) plus VAT total (BT-110) in minor units.',
      });
    }
  }

  return { valid: violations.length === 0, violations };
}

/**
 * Computes unrealized FX loss in minor units under HGB §256a imparity principle.
 * Unrealized gains are strictly 0n (`recognizeUnrealizedGains = false`), and
 * recognized unrealized losses are reversed on day 1 of the next period.
 */
export function computeHgb256aUnrealizedLossMinor(
  carryingAmountMinor: bigint,
  historicalRateMicros: bigint,
  periodEndRateMicros: bigint,
): { unrealizedGainMinor: bigint; unrealizedLossMinor: bigint; dayOneReversalMinor: bigint } {
  if (carryingAmountMinor < 0n || historicalRateMicros <= 0n || periodEndRateMicros <= 0n) {
    throw new RangeError('Invalid bigint minor-unit or FX rate inputs for HGB §256a calculation.');
  }
  const revaluedMinor = (carryingAmountMinor * periodEndRateMicros) / historicalRateMicros;
  if (revaluedMinor < carryingAmountMinor) {
    const loss = carryingAmountMinor - revaluedMinor;
    return {
      unrealizedGainMinor: 0n,
      unrealizedLossMinor: loss,
      dayOneReversalMinor: loss,
    };
  }
  return {
    unrealizedGainMinor: 0n,
    unrealizedLossMinor: 0n,
    dayOneReversalMinor: 0n,
  };
}

export const DE_PACK_EXTENSION_2027: CountryPackExtensions2027 = {
  packCode: 'DE',
  effectiveFrom: '2027-01-01',
  chartOfAccounts: 'SKR04',
  fxValuation: {
    standard: 'HGB_256A',
    recognizeUnrealizedGains: false,
    dayOneAutoReversal: true,
    impairmentLowerOfCostOrMarket: true,
  },
  costCenters: {
    primaryHook: 'KOST1',
    secondaryHook: 'KOST2',
    requiredForPosting: true,
  },
  archivePolicy: {
    regime: 'GoBD',
    retentionYears: 10,
    immutableAuditTrail: true,
  },
  eInvoicing: {
    standard: 'EN_16931_XRECHNUNG_3_0',
    cancelWindowHours: null,
    mandatoryBusinessTerms: ['BT-1', 'BT-2', 'BT-3', 'BT-5', 'BT-27', 'BT-31', 'BT-44', 'BT-81', 'BT-109', 'BT-110', 'BT-112'],
    paymentRails: ['SEPA_CT', 'SEPA_INST', 'BANK_TRANSFER'],
  },
  tenPointChecklist: {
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
  },
};

export const MY_PACK_EXTENSION_2027: CountryPackExtensions2027 = {
  packCode: 'MY',
  effectiveFrom: '2027-01-01',
  chartOfAccounts: 'IFRS_MY_STANDARD',
  fxValuation: {
    standard: 'IFRS_IAS21',
    recognizeUnrealizedGains: true,
    dayOneAutoReversal: false,
    impairmentLowerOfCostOrMarket: false,
  },
  costCenters: {
    primaryHook: 'COST_CENTRE_1',
    secondaryHook: 'PROJECT_CODE',
    requiredForPosting: false,
  },
  archivePolicy: {
    regime: 'LHDN_MY_STATUTORY',
    retentionYears: 7,
    immutableAuditTrail: true,
  },
  eInvoicing: {
    standard: 'MYINVOIS_UBL_2_1',
    cancelWindowHours: 72,
    mandatoryBusinessTerms: ['BT-1', 'BT-2', 'BT-3', 'BT-5', 'BT-27', 'BT-44', 'BT-109', 'BT-110', 'BT-112'],
    paymentRails: ['DUITNOW_QR', 'DUITNOW_TRANSFER', 'FPX'],
  },
  tenPointChecklist: {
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
  },
};

export function isTenPointChecklistComplete(ext: CountryPackExtensions2027): boolean {
  return Object.values(ext.tenPointChecklist).every((v) => v === true);
}
