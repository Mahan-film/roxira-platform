/**
 * Dual-regime period-end FX revaluation types supporting:
 * - HGB §256a (imparity principle: immediate loss recognition, historical-cost cap
 *   for non-short-term items > 365 days, short-term <= 365 days per sentence 2)
 * - IFRS IAS 21.23(a) (symmetric mark-to-market of monetary items in P&L)
 * - Paired Day-1 next-period auto-reversal vouchers
 *
 * All monetary amounts use exact `bigint` minor units and scaled integer FX rates
 * (`rateScaled / rateScale`) with zero floating-point arithmetic.
 */
import type { EntityManager } from 'typeorm';
import type { FxValuationPolicy2027 } from '../../country_packs/country-pack-2027-extensions';

export type MonetaryItemType = 'RECEIVABLE' | 'PAYABLE' | 'FX_BANK_ACCOUNT';

export type BalanceSheetSide = 'ASSET' | 'LIABILITY';

export type FxRevaluationRuleApplied =
  | 'SAME_CURRENCY_SKIPPED'
  | 'NO_FX_CHANGE'
  | 'IFRS_IAS21_SYMMETRIC_GAIN'
  | 'IFRS_IAS21_SYMMETRIC_LOSS'
  | 'HGB_256A_S1_LOSS_RECOGNIZED'
  | 'HGB_256A_S1_GAIN_SUPPRESSED'
  | 'HGB_256A_S2_SHORT_TERM_GAIN'
  | 'HGB_256A_S2_SHORT_TERM_LOSS'
  | 'HGB_256A_STRICT_CAP_GAIN_SUPPRESSED';

/**
 * Scaled rational FX rate:
 *   1 major unit of `fromCurrency` = (rateScaled / rateScale) major units of `toCurrency`.
 */
export interface ScaledFxRate {
  readonly rateScaled: bigint;
  readonly rateScale: bigint;
}

export interface ClosingFxRate extends ScaledFxRate {
  readonly tenantId: string;
  readonly currencyCode: string;
  readonly functionalCurrency: string;
  readonly asOfDate: string;
}

export interface OpenMonetaryItem {
  readonly itemId: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly branchId?: string;
  readonly costCenter1?: string;
  readonly costCenter2?: string;
  readonly itemType: MonetaryItemType;
  /** GL control/bank account code carrying this monetary item. */
  readonly accountCode: string;
  /** ISO 4217 transaction currency code (0-, 2-, or 3-decimal exponent). */
  readonly currencyCode: string;
  /** Open foreign-currency balance in minor units of `currencyCode` (non-negative). */
  readonly openForeignMinor: bigint;
  /** Historical carrying value in minor units of `functionalCurrency` (non-negative). */
  readonly carryingFunctionalMinor: bigint;
  /**
   * Optional explicit remaining term in days as of `periodEndDate`.
   * Under HGB_256A, required for RECEIVABLE/PAYABLE if `maturityDate` is omitted.
   * For FX_BANK_ACCOUNT (on demand), defaults to 0 when omitted.
   */
  readonly remainingTermDays?: number;
  /** Optional ISO YYYY-MM-DD maturity date used to compute `remainingTermDays`. */
  readonly maturityDate?: string;
  readonly reference?: string;
}

export interface FxRevaluationAccounts {
  readonly unrealizedFxGainAccountCode: string;
  readonly unrealizedFxLossAccountCode: string;
}

export interface FxRevaluationOptions {
  /**
   * When true under `HGB_256A`, suppresses unrealized gains even for short-term items
   * (`remainingTermDays <= 365`), enforcing a strict historical-cost cap across all maturities.
   * Defaults to false (statutory HGB §256a sentence 2 applies to items <= 365 days).
   */
  readonly strictHistoricalCostCap?: boolean;
}

export interface FxRevaluationRequest {
  readonly tenantId: string;
  readonly companyId: string;
  readonly functionalCurrency: string;
  readonly periodEndDate: string;
  /** Optional Day-1 reversal effective date; defaults to next calendar day after `periodEndDate`. */
  readonly nextPeriodStartDate?: string;
  readonly voucherNumberPrefix: string;
  readonly policy: FxValuationPolicy2027;
  readonly accounts: FxRevaluationAccounts;
  readonly items: readonly OpenMonetaryItem[];
  readonly closingRates: readonly ClosingFxRate[];
  readonly options?: FxRevaluationOptions;
}

export interface FxRevaluationRunInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly functionalCurrency: string;
  readonly periodEndDate: string;
  readonly nextPeriodStartDate?: string;
  readonly voucherNumberPrefix: string;
  readonly idempotencyKey: string;
  readonly policy: FxValuationPolicy2027;
  readonly accounts: FxRevaluationAccounts;
  readonly items?: readonly OpenMonetaryItem[];
  readonly closingRates?: readonly ClosingFxRate[];
  readonly options?: FxRevaluationOptions;
}

export interface FxRevaluationItemEvaluation {
  readonly itemId: string;
  readonly accountCode: string;
  readonly itemType: MonetaryItemType;
  readonly side: BalanceSheetSide;
  readonly currencyCode: string;
  readonly functionalCurrency: string;
  readonly openForeignMinor: bigint;
  readonly carryingFunctionalMinor: bigint;
  readonly closingFunctionalMinor: bigint;
  readonly newCarryingFunctionalMinor: bigint;
  readonly closingRateScaled: bigint | null;
  readonly closingRateScale: bigint | null;
  readonly remainingTermDays: number | null;
  readonly isShortTerm: boolean | null;
  /** Signed economic FX delta before policy capping (+ = gain, - = loss). */
  readonly rawDeltaMinor: bigint;
  /** Signed FX delta recognized in P&L after policy capping (+ = gain, - = loss). */
  readonly recognizedDeltaMinor: bigint;
  /** Positive unrealized gain suppressed by HGB §256a historical-cost cap. */
  readonly suppressedGainMinor: bigint;
  readonly ruleApplied: FxRevaluationRuleApplied;
  readonly branchId?: string;
  readonly costCenter1?: string;
  readonly costCenter2?: string;
  readonly reference?: string;
}

export type FxRevaluationVoucherType = 'FX_REVALUATION' | 'FX_REVALUATION_REVERSAL';

export interface FxRevaluationJournalLine {
  readonly lineNumber: number;
  readonly itemId: string;
  readonly accountCode: string;
  readonly debitMinor: bigint;
  readonly creditMinor: bigint;
  readonly functionalCurrency: string;
  readonly sourceCurrency: string;
  readonly openForeignMinor: bigint;
  readonly closingRateScaled: bigint;
  readonly closingRateScale: bigint;
  readonly ruleApplied: FxRevaluationRuleApplied;
  readonly description: string;
  readonly branchId?: string;
  readonly costCenter1?: string;
  readonly costCenter2?: string;
}

export interface FxRevaluationVoucher {
  readonly voucherNumber: string;
  readonly voucherType: FxRevaluationVoucherType;
  readonly tenantId: string;
  readonly companyId: string;
  readonly effectiveDate: string;
  readonly functionalCurrency: string;
  readonly reversesVoucherNumber?: string;
  readonly lines: readonly FxRevaluationJournalLine[];
  readonly totalDebitMinor: bigint;
  readonly totalCreditMinor: bigint;
}

export interface FxRevaluationSummary {
  readonly evaluatedItemCount: number;
  readonly adjustedItemCount: number;
  readonly skippedItemCount: number;
  readonly totalRecognizedGainMinor: bigint;
  readonly totalRecognizedLossMinor: bigint;
  /** Signed net P&L impact = totalRecognizedGainMinor - totalRecognizedLossMinor. */
  readonly netPnlImpactMinor: bigint;
  readonly totalSuppressedGainMinor: bigint;
}

export interface FxRevaluationResult {
  readonly tenantId: string;
  readonly companyId: string;
  readonly functionalCurrency: string;
  readonly periodEndDate: string;
  readonly nextPeriodStartDate: string | null;
  readonly standard: FxValuationPolicy2027['standard'];
  readonly dayOneAutoReversal: boolean;
  readonly evaluations: readonly FxRevaluationItemEvaluation[];
  readonly summary: FxRevaluationSummary;
  readonly revaluationVoucher: FxRevaluationVoucher | null;
  readonly reversalVoucher: FxRevaluationVoucher | null;
  readonly requestFingerprint: string;
  readonly idempotentReplay?: boolean;
}

export interface FxRevaluationRunRecord {
  readonly tenantId: string;
  readonly companyId: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly result: FxRevaluationResult;
}

export const FX_REVALUATION_DATA_PORT = Symbol('FX_REVALUATION_DATA_PORT');

export interface FxRevaluationDataPort {
  loadOpenMonetaryItems(
    manager: EntityManager,
    tenantId: string,
    companyId: string,
    asOfDate: string,
  ): Promise<readonly OpenMonetaryItem[]>;
  loadClosingRates(
    manager: EntityManager,
    tenantId: string,
    asOfDate: string,
    functionalCurrency: string,
  ): Promise<readonly ClosingFxRate[]>;
  findRunByIdempotencyKey(
    manager: EntityManager,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<FxRevaluationRunRecord | null>;
  saveRevaluationRun(
    manager: EntityManager,
    record: FxRevaluationRunRecord,
  ): Promise<FxRevaluationRunRecord>;
}
