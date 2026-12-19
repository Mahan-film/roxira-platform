/**
 * Dual-regime period-end FX revaluation engine supporting HGB §256a (imparity
 * principle with short-term sentence-2 exception) and IFRS IAS 21.23(a) (symmetric
 * P&L mark-to-market), with paired Day-1 next-period auto-reversal vouchers.
 *
 * Pure `bigint` minor-unit and scaled-integer FX math — zero floating point.
 * All persisted/loaded operations execute inside `TenantScope.within(...)`.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { createHash } from 'crypto';
import type { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import { getCurrencyExponent } from '../../country_packs/currency-exponents';
import { formatCurrencyMinor, MoneyFormatError } from '../money';
import {
  type BalanceSheetSide,
  type ClosingFxRate,
  FX_REVALUATION_DATA_PORT,
  type FxRevaluationDataPort,
  type FxRevaluationItemEvaluation,
  type FxRevaluationJournalLine,
  type FxRevaluationRequest,
  type FxRevaluationResult,
  type FxRevaluationRuleApplied,
  type FxRevaluationRunInput,
  type FxRevaluationVoucher,
  type MonetaryItemType,
  type OpenMonetaryItem,
} from './fx-revaluation.types';

const TENANT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HGB_256A_SHORT_TERM_DAYS = 365;
const MS_PER_DAY = 86_400_000n;

function assertTenantUuid(tenantId: string): void {
  if (!tenantId || !TENANT_UUID_RE.test(tenantId)) {
    throw new BadRequestException('A valid UUID tenantId is required.');
  }
}

function assertNonEmpty(value: string | undefined, label: string): string {
  const trimmed = value?.trim() ?? '';
  if (trimmed.length === 0) {
    throw new BadRequestException(`${label} is required.`);
  }
  return trimmed;
}

function parseIsoDateUtcMs(dateText: string, label: string): bigint {
  const match = ISO_DATE_RE.exec(dateText);
  if (!match) {
    throw new BadRequestException(`${label} must be a valid ISO date (YYYY-MM-DD).`);
  }
  const year = globalThis.parseInt(match[1], 10);
  const month = globalThis.parseInt(match[2], 10);
  const day = globalThis.parseInt(match[3], 10);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw new BadRequestException(`${label} is not a real calendar date: "${dateText}".`);
  }
  return BigInt(utcDate.getTime());
}

function formatUtcMsAsIsoDate(utcMs: bigint): string {
  const utcDate = new Date(globalThis.Number(utcMs));
  const y = utcDate.getUTCFullYear().toString().padStart(4, '0');
  const m = (utcDate.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = utcDate.getUTCDate().toString().padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addOneCalendarDay(isoDate: string): string {
  const ms = parseIsoDateUtcMs(isoDate, 'date');
  return formatUtcMsAsIsoDate(ms + MS_PER_DAY);
}

function diffDaysUtc(fromIsoDate: string, toIsoDate: string): number {
  const fromMs = parseIsoDateUtcMs(fromIsoDate, 'periodEndDate');
  const toMs = parseIsoDateUtcMs(toIsoDate, 'maturityDate');
  const diff = (toMs - fromMs) / MS_PER_DAY;
  return globalThis.Number(diff);
}

/**
 * Exact half-away-from-zero integer division for `numerator / denominator`.
 * Handles both even and odd positive denominators without floating-point math.
 */
export function divideBigIntHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new MoneyFormatError(`Invalid positive denominator: ${denominator}`);
  }
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const rounded = (absNum * 2n + denominator) / (denominator * 2n);
  return negative ? -rounded : rounded;
}

/**
 * Converts a foreign-currency minor-unit balance into functional-currency minor units
 * using exact scaled rational rate `rateScaled / rateScale` and ISO 4217 exponents.
 */
export function convertForeignMinorToFunctionalMinor(
  foreignMinor: bigint,
  foreignCurrency: string,
  functionalCurrency: string,
  rateScaled: bigint,
  rateScale: bigint,
): bigint {
  if (foreignMinor < 0n) {
    throw new BadRequestException('openForeignMinor cannot be negative.');
  }
  if (rateScaled <= 0n || rateScale <= 0n) {
    throw new BadRequestException('Closing FX rateScaled and rateScale must be positive bigints.');
  }
  const foreignExp = getCurrencyExponent(foreignCurrency);
  const functionalExp = getCurrencyExponent(functionalCurrency);
  const numerator = foreignMinor * rateScaled * (10n ** BigInt(functionalExp));
  const denominator = rateScale * (10n ** BigInt(foreignExp));
  return divideBigIntHalfUp(numerator, denominator);
}

function sideOf(itemType: MonetaryItemType): BalanceSheetSide {
  return itemType === 'PAYABLE' ? 'LIABILITY' : 'ASSET';
}

function assertVoucherBalanced(voucher: FxRevaluationVoucher): void {
  let debit = 0n;
  let credit = 0n;
  for (const line of voucher.lines) {
    if (line.debitMinor < 0n || line.creditMinor < 0n) {
      throw new BadRequestException(`Negative amount in voucher ${voucher.voucherNumber} line ${line.lineNumber}.`);
    }
    debit += line.debitMinor;
    credit += line.creditMinor;
  }
  if (debit !== credit || debit !== voucher.totalDebitMinor || credit !== voucher.totalCreditMinor) {
    throw new BadRequestException(
      `Voucher ${voucher.voucherNumber} is unbalanced: debit=${debit} credit=${credit}.`,
    );
  }
}

function buildReversalVoucher(
  revaluationVoucher: FxRevaluationVoucher,
  nextPeriodStartDate: string,
): FxRevaluationVoucher {
  const reversalLines: FxRevaluationJournalLine[] = revaluationVoucher.lines.map((line) => ({
    ...line,
    debitMinor: line.creditMinor,
    creditMinor: line.debitMinor,
    description: `Day-1 reversal of ${revaluationVoucher.voucherNumber}: ${line.description}`,
  }));

  const reversal: FxRevaluationVoucher = {
    voucherNumber: `${revaluationVoucher.voucherNumber}-REV`,
    voucherType: 'FX_REVALUATION_REVERSAL',
    tenantId: revaluationVoucher.tenantId,
    companyId: revaluationVoucher.companyId,
    effectiveDate: nextPeriodStartDate,
    functionalCurrency: revaluationVoucher.functionalCurrency,
    reversesVoucherNumber: revaluationVoucher.voucherNumber,
    lines: reversalLines,
    totalDebitMinor: revaluationVoucher.totalCreditMinor,
    totalCreditMinor: revaluationVoucher.totalDebitMinor,
  };

  assertVoucherBalanced(reversal);
  return reversal;
}

function canonicalStringify(value: unknown): string {
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalStringify(entry)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(obj[key])}`).join(',')}}`;
}

function computeFingerprint(request: FxRevaluationRequest): string {
  const sortedItems = [...request.items].sort((a, b) => a.itemId.localeCompare(b.itemId));
  const sortedRates = [...request.closingRates].sort((a, b) =>
    `${a.currencyCode}:${a.functionalCurrency}:${a.asOfDate}`.localeCompare(
      `${b.currencyCode}:${b.functionalCurrency}:${b.asOfDate}`,
    ),
  );
  const canonical = canonicalStringify({
    tenantId: request.tenantId,
    companyId: request.companyId,
    functionalCurrency: request.functionalCurrency.trim().toUpperCase(),
    periodEndDate: request.periodEndDate,
    nextPeriodStartDate: request.nextPeriodStartDate,
    voucherNumberPrefix: request.voucherNumberPrefix,
    policy: request.policy,
    accounts: request.accounts,
    options: request.options ?? {},
    items: sortedItems,
    closingRates: sortedRates,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function resolveRemainingTermDays(
  item: OpenMonetaryItem,
  periodEndDate: string,
  requireTerm: boolean,
): number | null {
  if (item.remainingTermDays !== undefined) {
    if (!globalThis.Number.isInteger(item.remainingTermDays)) {
      throw new BadRequestException(`Item ${item.itemId} has non-integer remainingTermDays.`);
    }
    return item.remainingTermDays;
  }
  if (item.maturityDate !== undefined) {
    return diffDaysUtc(periodEndDate, item.maturityDate);
  }
  if (item.itemType === 'FX_BANK_ACCOUNT') {
    return 0;
  }
  if (requireTerm) {
    throw new BadRequestException(
      `Item ${item.itemId} (${item.itemType}) requires remainingTermDays or maturityDate under HGB_256A.`,
    );
  }
  return null;
}

@Injectable()
export class FxRevaluationService {
  constructor(
    @Inject(TenantScope) private readonly tenantScope: TenantScope,
    @Optional()
    @Inject(FX_REVALUATION_DATA_PORT)
    private readonly dataPort?: FxRevaluationDataPort,
  ) {}

  /**
   * Pure deterministic FX revaluation calculation using exact `bigint` minor units.
   * Produces item-level audit evaluations, the balanced period-end revaluation voucher,
   * and the paired Day-1 next-period auto-reversal voucher when `policy.dayOneAutoReversal` is true.
   */
  computeRevaluation(request: FxRevaluationRequest): FxRevaluationResult {
    assertTenantUuid(request.tenantId);
    const companyId = assertNonEmpty(request.companyId, 'companyId');
    const voucherNumberPrefix = assertNonEmpty(request.voucherNumberPrefix, 'voucherNumberPrefix');
    const functionalCurrency = assertNonEmpty(request.functionalCurrency, 'functionalCurrency').toUpperCase();
    getCurrencyExponent(functionalCurrency);

    const periodEndMs = parseIsoDateUtcMs(request.periodEndDate, 'periodEndDate');
    const nextPeriodStartDate = request.policy.dayOneAutoReversal
      ? (request.nextPeriodStartDate ?? addOneCalendarDay(request.periodEndDate))
      : null;

    if (nextPeriodStartDate !== null) {
      const nextStartMs = parseIsoDateUtcMs(nextPeriodStartDate, 'nextPeriodStartDate');
      if (nextStartMs <= periodEndMs) {
        throw new BadRequestException('nextPeriodStartDate must be strictly after periodEndDate.');
      }
    }

    const gainAccount = assertNonEmpty(
      request.accounts?.unrealizedFxGainAccountCode,
      'accounts.unrealizedFxGainAccountCode',
    );
    const lossAccount = assertNonEmpty(
      request.accounts?.unrealizedFxLossAccountCode,
      'accounts.unrealizedFxLossAccountCode',
    );

    const standard = request.policy?.standard;
    if (standard !== 'HGB_256A' && standard !== 'IFRS_IAS21') {
      throw new BadRequestException(`Unsupported FX valuation standard: "${String(standard)}".`);
    }

    const strictCap = request.options?.strictHistoricalCostCap === true;

    // Index closing rates and enforce tenant isolation fail-closed.
    const rateMap = new Map<string, ClosingFxRate>();
    for (const rate of request.closingRates) {
      if (rate.tenantId !== request.tenantId) {
        throw new ForbiddenException(
          `Cross-tenant closing FX rate rejected for currency ${rate.currencyCode}.`,
        );
      }
      const fromCode = assertNonEmpty(rate.currencyCode, 'rate.currencyCode').toUpperCase();
      const toCode = assertNonEmpty(rate.functionalCurrency, 'rate.functionalCurrency').toUpperCase();
      getCurrencyExponent(fromCode);
      getCurrencyExponent(toCode);
      if (toCode !== functionalCurrency) {
        continue;
      }
      if (rate.asOfDate !== request.periodEndDate) {
        throw new BadRequestException(
          `Closing FX rate for ${fromCode} has mismatched asOfDate "${rate.asOfDate}" (expected "${request.periodEndDate}").`,
        );
      }
      if (rate.rateScaled <= 0n || rate.rateScale <= 0n) {
        throw new BadRequestException(`Closing FX rate for ${fromCode} must have positive rateScaled and rateScale.`);
      }
      if (rateMap.has(fromCode)) {
        throw new BadRequestException(`Duplicate closing FX rate provided for currency ${fromCode}.`);
      }
      rateMap.set(fromCode, rate);
    }

    const seenItemIds = new Set<string>();
    const evaluations: FxRevaluationItemEvaluation[] = [];
    const journalLines: FxRevaluationJournalLine[] = [];

    let totalRecognizedGainMinor = 0n;
    let totalRecognizedLossMinor = 0n;
    let totalSuppressedGainMinor = 0n;
    let adjustedItemCount = 0;
    let skippedItemCount = 0;
    let totalDebitMinor = 0n;
    let totalCreditMinor = 0n;
    let lineNumber = 1;

    for (const item of request.items) {
      if (item.tenantId !== request.tenantId) {
        throw new ForbiddenException(
          `Cross-tenant monetary item "${item.itemId}" rejected.`,
        );
      }
      if (item.companyId !== companyId) {
        throw new ForbiddenException(
          `Cross-company monetary item "${item.itemId}" rejected (expected "${companyId}").`,
        );
      }
      const itemId = assertNonEmpty(item.itemId, 'item.itemId');
      if (seenItemIds.has(itemId)) {
        throw new BadRequestException(`Duplicate itemId "${itemId}" in revaluation batch.`);
      }
      seenItemIds.add(itemId);

      const accountCode = assertNonEmpty(item.accountCode, `item ${itemId} accountCode`);
      const itemCurrency = assertNonEmpty(item.currencyCode, `item ${itemId} currencyCode`).toUpperCase();
      getCurrencyExponent(itemCurrency);

      if (item.openForeignMinor < 0n || item.carryingFunctionalMinor < 0n) {
        throw new BadRequestException(`Item "${itemId}" balances cannot be negative.`);
      }

      const side = sideOf(item.itemType);

      if (itemCurrency === functionalCurrency) {
        skippedItemCount += 1;
        evaluations.push({
          itemId,
          accountCode,
          itemType: item.itemType,
          side,
          currencyCode: itemCurrency,
          functionalCurrency,
          openForeignMinor: item.openForeignMinor,
          carryingFunctionalMinor: item.carryingFunctionalMinor,
          closingFunctionalMinor: item.carryingFunctionalMinor,
          newCarryingFunctionalMinor: item.carryingFunctionalMinor,
          closingRateScaled: null,
          closingRateScale: null,
          remainingTermDays: null,
          isShortTerm: null,
          rawDeltaMinor: 0n,
          recognizedDeltaMinor: 0n,
          suppressedGainMinor: 0n,
          ruleApplied: 'SAME_CURRENCY_SKIPPED',
          branchId: item.branchId,
          costCenter1: item.costCenter1,
          costCenter2: item.costCenter2,
          reference: item.reference,
        });
        continue;
      }

      const rate = rateMap.get(itemCurrency);
      if (!rate) {
        throw new BadRequestException(
          `Missing closing FX rate for ${itemCurrency}/${functionalCurrency} on ${request.periodEndDate}.`,
        );
      }

      const remainingTermDays = resolveRemainingTermDays(
        item,
        request.periodEndDate,
        standard === 'HGB_256A',
      );
      const isShortTerm =
        remainingTermDays !== null ? remainingTermDays <= HGB_256A_SHORT_TERM_DAYS : null;

      const closingFunctionalMinor = convertForeignMinorToFunctionalMinor(
        item.openForeignMinor,
        itemCurrency,
        functionalCurrency,
        rate.rateScaled,
        rate.rateScale,
      );

      // Economic FX delta (+ = unrealized gain, - = unrealized loss)
      const rawDeltaMinor =
        side === 'ASSET'
          ? closingFunctionalMinor - item.carryingFunctionalMinor
          : item.carryingFunctionalMinor - closingFunctionalMinor;

      let recognizedDeltaMinor = 0n;
      let suppressedGainMinor = 0n;
      let ruleApplied: FxRevaluationRuleApplied = 'NO_FX_CHANGE';

      if (rawDeltaMinor === 0n) {
        ruleApplied = 'NO_FX_CHANGE';
      } else if (standard === 'IFRS_IAS21') {
        recognizedDeltaMinor = rawDeltaMinor;
        ruleApplied =
          rawDeltaMinor > 0n ? 'IFRS_IAS21_SYMMETRIC_GAIN' : 'IFRS_IAS21_SYMMETRIC_LOSS';
      } else if (rawDeltaMinor < 0n) {
        // HGB §256a: unrealized losses are always recognized immediately.
        recognizedDeltaMinor = rawDeltaMinor;
        ruleApplied = isShortTerm
          ? 'HGB_256A_S2_SHORT_TERM_LOSS'
          : 'HGB_256A_S1_LOSS_RECOGNIZED';
      } else if (strictCap) {
        recognizedDeltaMinor = 0n;
        suppressedGainMinor = rawDeltaMinor;
        ruleApplied = 'HGB_256A_STRICT_CAP_GAIN_SUPPRESSED';
      } else if (isShortTerm) {
        // HGB §256a sentence 2: short-term items (remaining term <= 365 days) recognize gains.
        recognizedDeltaMinor = rawDeltaMinor;
        ruleApplied = 'HGB_256A_S2_SHORT_TERM_GAIN';
      } else {
        // HGB §256a sentence 1: non-short-term gains are capped at historical acquisition cost.
        recognizedDeltaMinor = 0n;
        suppressedGainMinor = rawDeltaMinor;
        ruleApplied = 'HGB_256A_S1_GAIN_SUPPRESSED';
      }

      const newCarryingFunctionalMinor =
        side === 'ASSET'
          ? item.carryingFunctionalMinor + recognizedDeltaMinor
          : item.carryingFunctionalMinor - recognizedDeltaMinor;

      if (recognizedDeltaMinor > 0n) {
        totalRecognizedGainMinor += recognizedDeltaMinor;
        adjustedItemCount += 1;
      } else if (recognizedDeltaMinor < 0n) {
        totalRecognizedLossMinor += -recognizedDeltaMinor;
        adjustedItemCount += 1;
      } else {
        skippedItemCount += 1;
      }
      totalSuppressedGainMinor += suppressedGainMinor;

      evaluations.push({
        itemId,
        accountCode,
        itemType: item.itemType,
        side,
        currencyCode: itemCurrency,
        functionalCurrency,
        openForeignMinor: item.openForeignMinor,
        carryingFunctionalMinor: item.carryingFunctionalMinor,
        closingFunctionalMinor,
        newCarryingFunctionalMinor,
        closingRateScaled: rate.rateScaled,
        closingRateScale: rate.rateScale,
        remainingTermDays,
        isShortTerm,
        rawDeltaMinor,
        recognizedDeltaMinor,
        suppressedGainMinor,
        ruleApplied,
        branchId: item.branchId,
        costCenter1: item.costCenter1,
        costCenter2: item.costCenter2,
        reference: item.reference,
      });

      if (recognizedDeltaMinor !== 0n) {
        const isGain = recognizedDeltaMinor > 0n;
        const absDelta = isGain ? recognizedDeltaMinor : -recognizedDeltaMinor;
        const formattedForeign = formatCurrencyMinor(item.openForeignMinor, itemCurrency);
        const descBase = `FX reval ${standard} ${itemId} (${itemCurrency} ${formattedForeign})`;

        if (isGain) {
          // Asset up OR Liability down: DR item account, CR unrealized FX gain
          journalLines.push({
            lineNumber: lineNumber++,
            itemId,
            accountCode,
            debitMinor: absDelta,
            creditMinor: 0n,
            functionalCurrency,
            sourceCurrency: itemCurrency,
            openForeignMinor: item.openForeignMinor,
            closingRateScaled: rate.rateScaled,
            closingRateScale: rate.rateScale,
            ruleApplied,
            description: `${descBase} gain adjustment`,
            branchId: item.branchId,
            costCenter1: item.costCenter1,
            costCenter2: item.costCenter2,
          });
          journalLines.push({
            lineNumber: lineNumber++,
            itemId,
            accountCode: gainAccount,
            debitMinor: 0n,
            creditMinor: absDelta,
            functionalCurrency,
            sourceCurrency: itemCurrency,
            openForeignMinor: item.openForeignMinor,
            closingRateScaled: rate.rateScaled,
            closingRateScale: rate.rateScale,
            ruleApplied,
            description: `${descBase} unrealized FX gain`,
            branchId: item.branchId,
            costCenter1: item.costCenter1,
            costCenter2: item.costCenter2,
          });
        } else {
          // Asset down OR Liability up: DR unrealized FX loss, CR item account
          journalLines.push({
            lineNumber: lineNumber++,
            itemId,
            accountCode: lossAccount,
            debitMinor: absDelta,
            creditMinor: 0n,
            functionalCurrency,
            sourceCurrency: itemCurrency,
            openForeignMinor: item.openForeignMinor,
            closingRateScaled: rate.rateScaled,
            closingRateScale: rate.rateScale,
            ruleApplied,
            description: `${descBase} unrealized FX loss`,
            branchId: item.branchId,
            costCenter1: item.costCenter1,
            costCenter2: item.costCenter2,
          });
          journalLines.push({
            lineNumber: lineNumber++,
            itemId,
            accountCode,
            debitMinor: 0n,
            creditMinor: absDelta,
            functionalCurrency,
            sourceCurrency: itemCurrency,
            openForeignMinor: item.openForeignMinor,
            closingRateScaled: rate.rateScaled,
            closingRateScale: rate.rateScale,
            ruleApplied,
            description: `${descBase} loss adjustment`,
            branchId: item.branchId,
            costCenter1: item.costCenter1,
            costCenter2: item.costCenter2,
          });
        }

        totalDebitMinor += absDelta;
        totalCreditMinor += absDelta;
      }
    }

    let revaluationVoucher: FxRevaluationVoucher | null = null;
    let reversalVoucher: FxRevaluationVoucher | null = null;

    if (journalLines.length > 0) {
      revaluationVoucher = {
        voucherNumber: `${voucherNumberPrefix}-${request.periodEndDate}`,
        voucherType: 'FX_REVALUATION',
        tenantId: request.tenantId,
        companyId,
        effectiveDate: request.periodEndDate,
        functionalCurrency,
        lines: journalLines,
        totalDebitMinor,
        totalCreditMinor,
      };
      assertVoucherBalanced(revaluationVoucher);

      if (request.policy.dayOneAutoReversal && nextPeriodStartDate !== null) {
        reversalVoucher = buildReversalVoucher(revaluationVoucher, nextPeriodStartDate);
      }
    }

    const requestFingerprint = computeFingerprint(request);

    return {
      tenantId: request.tenantId,
      companyId,
      functionalCurrency,
      periodEndDate: request.periodEndDate,
      nextPeriodStartDate,
      standard,
      dayOneAutoReversal: request.policy.dayOneAutoReversal,
      evaluations,
      summary: {
        evaluatedItemCount: evaluations.length,
        adjustedItemCount,
        skippedItemCount,
        totalRecognizedGainMinor,
        totalRecognizedLossMinor,
        netPnlImpactMinor: totalRecognizedGainMinor - totalRecognizedLossMinor,
        totalSuppressedGainMinor,
      },
      revaluationVoucher,
      reversalVoucher,
      requestFingerprint,
    };
  }

  /**
   * Executes a tenant-scoped, idempotent FX revaluation run inside `TenantScope.within(...)`.
   * Re-running with the same idempotencyKey + identical payload returns the stored result;
   * reusing the same idempotencyKey with a different payload throws HTTP 409 ConflictException.
   */
  async runRevaluation(
    input: FxRevaluationRunInput,
    manager?: EntityManager,
  ): Promise<FxRevaluationResult> {
    assertTenantUuid(input.tenantId);
    const idempotencyKey = assertNonEmpty(input.idempotencyKey, 'idempotencyKey');

    if (!this.dataPort) {
      throw new BadRequestException('FX_REVALUATION_DATA_PORT is not configured.');
    }
    const dataPort = this.dataPort;

    return this.tenantScope.within(input.tenantId, manager, async (scopedManager) => {
      const items =
        input.items ??
        (await dataPort.loadOpenMonetaryItems(
          scopedManager,
          input.tenantId,
          input.companyId,
          input.periodEndDate,
        ));
      const closingRates =
        input.closingRates ??
        (await dataPort.loadClosingRates(
          scopedManager,
          input.tenantId,
          input.periodEndDate,
          input.functionalCurrency,
        ));

      const request: FxRevaluationRequest = {
        tenantId: input.tenantId,
        companyId: input.companyId,
        functionalCurrency: input.functionalCurrency,
        periodEndDate: input.periodEndDate,
        nextPeriodStartDate: input.nextPeriodStartDate,
        voucherNumberPrefix: input.voucherNumberPrefix,
        policy: input.policy,
        accounts: input.accounts,
        items,
        closingRates,
        options: input.options,
      };

      const result = this.computeRevaluation(request);

      const existing = await dataPort.findRunByIdempotencyKey(
        scopedManager,
        input.tenantId,
        idempotencyKey,
      );
      if (existing) {
        if (existing.requestFingerprint !== result.requestFingerprint) {
          throw new ConflictException(
            `Idempotency key "${idempotencyKey}" was already used with a different FX revaluation payload.`,
          );
        }
        return {
          ...existing.result,
          idempotentReplay: true,
        };
      }

      await dataPort.saveRevaluationRun(scopedManager, {
        tenantId: input.tenantId,
        companyId: input.companyId,
        idempotencyKey,
        requestFingerprint: result.requestFingerprint,
        result,
      });

      return {
        ...result,
        idempotentReplay: false,
      };
    });
  }
}
