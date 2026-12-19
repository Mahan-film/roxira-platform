import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TenantScope } from '../../access/services/tenant-scope';
import {
  DE_PACK_EXTENSION_2027,
  type FxValuationPolicy2027,
  MY_PACK_EXTENSION_2027,
} from '../../country_packs/country-pack-2027-extensions';
import { UnsupportedCurrencyError } from '../../country_packs/currency-exponents';
import {
  addOneCalendarDay,
  convertForeignMinorToFunctionalMinor,
  divideBigIntHalfUp,
  FxRevaluationService,
} from './fx-revaluation.service';
import type {
  ClosingFxRate,
  FxRevaluationDataPort,
  FxRevaluationRunRecord,
  FxRevaluationVoucher,
  OpenMonetaryItem,
} from './fx-revaluation.types';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const COMPANY_A = 'COMP-EU-01';
const PERIOD_END = '2027-12-31';

const ACCOUNTS = {
  unrealizedFxGainAccountCode: '4840',
  unrealizedFxLossAccountCode: '6880',
};

const RATE_SCALE = 1_000_000n;

function makeRate(
  currencyCode: string,
  functionalCurrency: string,
  rateScaled: bigint,
  overrides: Partial<ClosingFxRate> = {},
): ClosingFxRate {
  return {
    tenantId: TENANT_A,
    currencyCode,
    functionalCurrency,
    asOfDate: PERIOD_END,
    rateScaled,
    rateScale: RATE_SCALE,
    ...overrides,
  };
}

function makeItem(overrides: Partial<OpenMonetaryItem> = {}): OpenMonetaryItem {
  return {
    itemId: 'AR-001',
    tenantId: TENANT_A,
    companyId: COMPANY_A,
    branchId: 'BR-01',
    costCenter1: 'KOST-SALES',
    costCenter2: 'PROJ-ALPHA',
    itemType: 'RECEIVABLE',
    accountCode: '1200',
    currencyCode: 'USD',
    openForeignMinor: 100_000n, // USD 1,000.00
    carryingFunctionalMinor: 90_000n, // EUR 900.00
    remainingTermDays: 90,
    reference: 'INV-2027-001',
    ...overrides,
  };
}

function assertVoucherBalanced(voucher: FxRevaluationVoucher): void {
  const debit = voucher.lines.reduce((sum, l) => sum + l.debitMinor, 0n);
  const credit = voucher.lines.reduce((sum, l) => sum + l.creditMinor, 0n);
  expect(debit).toBe(credit);
  expect(debit).toBe(voucher.totalDebitMinor);
  expect(credit).toBe(voucher.totalCreditMinor);
}

function createFakeTenantScope() {
  const calls: Array<{ tenantId: string; managerPassed: boolean }> = [];
  const fakeManager = { scoped: true } as unknown as EntityManager;
  const tenantScope = {
    within: jest.fn(
      async <T>(
        tenantId: string,
        manager: EntityManager | undefined,
        fn: (m: EntityManager) => Promise<T>,
      ): Promise<T> => {
        calls.push({ tenantId, managerPassed: Boolean(manager) });
        return fn(manager ?? fakeManager);
      },
    ),
  } as unknown as TenantScope;
  return { tenantScope, fakeManager, calls };
}

describe('FxRevaluationService', () => {
  describe('divideBigIntHalfUp & multi-currency exponent conversions', () => {
    it('rounds exact halves away from zero for even and odd positive denominators', () => {
      expect(divideBigIntHalfUp(1n, 2n)).toBe(1n);
      expect(divideBigIntHalfUp(3n, 2n)).toBe(2n);
      expect(divideBigIntHalfUp(-1n, 2n)).toBe(-1n);
      expect(divideBigIntHalfUp(-3n, 2n)).toBe(-2n);
      expect(divideBigIntHalfUp(1n, 3n)).toBe(0n);
      expect(divideBigIntHalfUp(2n, 3n)).toBe(1n);
      expect(divideBigIntHalfUp(3n, 6n)).toBe(1n);
      expect(divideBigIntHalfUp(0n, 7n)).toBe(0n);
      expect(() => divideBigIntHalfUp(10n, 0n)).toThrow();
      expect(() => divideBigIntHalfUp(10n, -5n)).toThrow();
    });

    it('converts across 0-, 2-, and 3-decimal ISO 4217 currencies with exact bigint math', () => {
      // EUR (2) -> USD (2): 100.00 EUR * 1.123456 = 112.3456 USD -> 112.35 USD (11235n)
      expect(
        convertForeignMinorToFunctionalMinor(10_000n, 'EUR', 'USD', 1_123_456n, 1_000_000n),
      ).toBe(11_235n);

      // EUR (2) -> JPY (0): 100.00 EUR * 165.4321 = 16543.21 JPY -> 16543n
      expect(
        convertForeignMinorToFunctionalMinor(10_000n, 'EUR', 'JPY', 165_432_100n, 1_000_000n),
      ).toBe(16_543n);

      // EUR (2) -> JPY (0) exact half-up: 100.00 EUR * 165.505 = 16550.5 JPY -> 16551n
      expect(
        convertForeignMinorToFunctionalMinor(10_000n, 'EUR', 'JPY', 165_505_000n, 1_000_000n),
      ).toBe(16_551n);

      // KWD (3) -> EUR (2) exact half-up: 1.000 KWD * 3.005 = 3.005 EUR -> 3.01 EUR (301n)
      expect(
        convertForeignMinorToFunctionalMinor(1_000n, 'KWD', 'EUR', 3_005_000n, 1_000_000n),
      ).toBe(301n);

      // JPY (0) -> OMR (3): 1,000 JPY * 0.002512 = 2.512 OMR (2512n)
      expect(
        convertForeignMinorToFunctionalMinor(1_000n, 'JPY', 'OMR', 2_512n, 1_000_000n),
      ).toBe(2_512n);

      // IRR (0) -> EUR (2): 500,000 IRR * 0.000022 = 11.00 EUR (1100n)
      expect(
        convertForeignMinorToFunctionalMinor(500_000n, 'IRR', 'EUR', 22n, 1_000_000n),
      ).toBe(1_100n);

      // EUR (2) -> KWD (3): 100.00 EUR * 0.332456 = 33.2456 KWD -> 33.246 KWD (33246n)
      expect(
        convertForeignMinorToFunctionalMinor(10_000n, 'EUR', 'KWD', 332_456n, 1_000_000n),
      ).toBe(33_246n);

      // Unknown currency fails closed
      expect(() =>
        convertForeignMinorToFunctionalMinor(100n, 'ZZZ', 'EUR', 1_000_000n, 1_000_000n),
      ).toThrow(UnsupportedCurrencyError);
    });

    it('preserves precision beyond Number.MAX_SAFE_INTEGER', () => {
      const hugeForeignMinor = 90_000_000_000_000_001n;
      const converted = convertForeignMinorToFunctionalMinor(
        hugeForeignMinor,
        'USD',
        'EUR',
        1_000_000n,
        1_000_000n,
      );
      expect(converted).toBe(90_000_000_000_000_001n);
    });
  });

  describe('HGB_256A imparity principle & short-term sentence-2 exception', () => {
    const { tenantScope } = createFakeTenantScope();
    const service = new FxRevaluationService(tenantScope);

    it('suppresses unrealized gains on long-term receivables (> 365 days) and emits no voucher', () => {
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          makeItem({
            itemId: 'AR-LT-GAIN',
            openForeignMinor: 100_000n, // USD 1,000.00
            carryingFunctionalMinor: 90_000n, // EUR 900.00
            remainingTermDays: 366,
          }),
        ],
        closingRates: [makeRate('USD', 'EUR', 950_000n)], // closing = EUR 950.00 (+50.00 gain)
      });

      const evalItem = result.evaluations[0];
      expect(evalItem.closingFunctionalMinor).toBe(95_000n);
      expect(evalItem.rawDeltaMinor).toBe(5_000n);
      expect(evalItem.recognizedDeltaMinor).toBe(0n);
      expect(evalItem.suppressedGainMinor).toBe(5_000n);
      expect(evalItem.newCarryingFunctionalMinor).toBe(90_000n);
      expect(evalItem.isShortTerm).toBe(false);
      expect(evalItem.ruleApplied).toBe('HGB_256A_S1_GAIN_SUPPRESSED');

      expect(result.summary.totalRecognizedGainMinor).toBe(0n);
      expect(result.summary.totalRecognizedLossMinor).toBe(0n);
      expect(result.summary.totalSuppressedGainMinor).toBe(5_000n);
      expect(result.revaluationVoucher).toBeNull();
      expect(result.reversalVoucher).toBeNull();
    });

    it('recognizes unrealized losses immediately on long-term receivables and payables', () => {
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          // Long-term AR: carrying EUR 900.00, closing EUR 850.00 => loss EUR 50.00
          makeItem({
            itemId: 'AR-LT-LOSS',
            itemType: 'RECEIVABLE',
            accountCode: '1200',
            openForeignMinor: 100_000n,
            carryingFunctionalMinor: 90_000n,
            remainingTermDays: 500,
          }),
          // Long-term AP: carrying EUR 900.00, closing EUR 960.00 => loss EUR 60.00
          makeItem({
            itemId: 'AP-LT-LOSS',
            itemType: 'PAYABLE',
            accountCode: '3300',
            currencyCode: 'GBP',
            openForeignMinor: 80_000n,
            carryingFunctionalMinor: 90_000n,
            remainingTermDays: 730,
          }),
        ],
        closingRates: [
          makeRate('USD', 'EUR', 850_000n), // 1,000 USD -> 850 EUR
          makeRate('GBP', 'EUR', 1_200_000n), // 800 GBP -> 960 EUR
        ],
      });

      expect(result.evaluations[0].ruleApplied).toBe('HGB_256A_S1_LOSS_RECOGNIZED');
      expect(result.evaluations[0].recognizedDeltaMinor).toBe(-5_000n);
      expect(result.evaluations[0].newCarryingFunctionalMinor).toBe(85_000n);

      expect(result.evaluations[1].ruleApplied).toBe('HGB_256A_S1_LOSS_RECOGNIZED');
      expect(result.evaluations[1].recognizedDeltaMinor).toBe(-6_000n);
      expect(result.evaluations[1].newCarryingFunctionalMinor).toBe(96_000n);

      expect(result.summary.totalRecognizedLossMinor).toBe(11_000n);
      expect(result.summary.totalRecognizedGainMinor).toBe(0n);
      expect(result.summary.netPnlImpactMinor).toBe(-11_000n);

      expect(result.revaluationVoucher).not.toBeNull();
      expect(result.reversalVoucher).not.toBeNull();
      assertVoucherBalanced(result.revaluationVoucher!);
      assertVoucherBalanced(result.reversalVoucher!);

      // Verify exact paired Day-1 reversal date & line inversion
      expect(result.revaluationVoucher!.effectiveDate).toBe('2027-12-31');
      expect(result.reversalVoucher!.effectiveDate).toBe('2028-01-01');
      expect(result.reversalVoucher!.reversesVoucherNumber).toBe(
        result.revaluationVoucher!.voucherNumber,
      );
      for (let i = 0; i < result.revaluationVoucher!.lines.length; i++) {
        const revalLine = result.revaluationVoucher!.lines[i];
        const revLine = result.reversalVoucher!.lines[i];
        expect(revLine.accountCode).toBe(revalLine.accountCode);
        expect(revLine.debitMinor).toBe(revalLine.creditMinor);
        expect(revLine.creditMinor).toBe(revalLine.debitMinor);
        expect(revLine.costCenter1).toBe(revalLine.costCenter1);
        expect(revLine.costCenter2).toBe(revalLine.costCenter2);
        expect(revLine.branchId).toBe(revalLine.branchId);
      }
    });

    it('recognizes unrealized gains on short-term items (<= 365 days) per HGB §256a sentence 2', () => {
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          // Exact 365-day boundary => short-term
          makeItem({
            itemId: 'AR-365',
            openForeignMinor: 100_000n,
            carryingFunctionalMinor: 90_000n,
            remainingTermDays: 365,
          }),
          // Derived from maturityDate across leap year 2028 (91 days)
          makeItem({
            itemId: 'AP-MAT',
            itemType: 'PAYABLE',
            accountCode: '3300',
            openForeignMinor: 100_000n,
            carryingFunctionalMinor: 98_000n,
            remainingTermDays: undefined,
            maturityDate: '2028-03-31',
          }),
          // FX bank account defaults to 0 days (on-demand)
          makeItem({
            itemId: 'BANK-USD',
            itemType: 'FX_BANK_ACCOUNT',
            accountCode: '1810',
            openForeignMinor: 50_000n,
            carryingFunctionalMinor: 45_000n,
            remainingTermDays: undefined,
            maturityDate: undefined,
          }),
        ],
        closingRates: [makeRate('USD', 'EUR', 950_000n)],
      });

      expect(result.evaluations[0].ruleApplied).toBe('HGB_256A_S2_SHORT_TERM_GAIN');
      expect(result.evaluations[0].recognizedDeltaMinor).toBe(5_000n);
      expect(result.evaluations[0].isShortTerm).toBe(true);

      expect(result.evaluations[1].remainingTermDays).toBe(91);
      expect(result.evaluations[1].ruleApplied).toBe('HGB_256A_S2_SHORT_TERM_GAIN');
      expect(result.evaluations[1].recognizedDeltaMinor).toBe(3_000n);

      expect(result.evaluations[2].remainingTermDays).toBe(0);
      expect(result.evaluations[2].ruleApplied).toBe('HGB_256A_S2_SHORT_TERM_GAIN');
      expect(result.evaluations[2].recognizedDeltaMinor).toBe(2_500n);

      expect(result.summary.totalRecognizedGainMinor).toBe(10_500n);
      expect(result.revaluationVoucher).not.toBeNull();
      expect(result.reversalVoucher).not.toBeNull();
      assertVoucherBalanced(result.revaluationVoucher!);
      assertVoucherBalanced(result.reversalVoucher!);
    });

    it('suppresses long-term payable unrealized gains and enforces strictHistoricalCostCap when requested', () => {
      const longTermPayable = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          makeItem({
            itemId: 'AP-LT-GAIN',
            itemType: 'PAYABLE',
            accountCode: '3300',
            openForeignMinor: 100_000n,
            carryingFunctionalMinor: 98_000n,
            remainingTermDays: 400,
          }),
        ],
        closingRates: [makeRate('USD', 'EUR', 920_000n)],
      });
      expect(longTermPayable.evaluations[0].ruleApplied).toBe('HGB_256A_S1_GAIN_SUPPRESSED');
      expect(longTermPayable.evaluations[0].suppressedGainMinor).toBe(6_000n);

      const strictShortTerm = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          makeItem({
            itemId: 'AR-ST-CAPPED',
            openForeignMinor: 100_000n,
            carryingFunctionalMinor: 90_000n,
            remainingTermDays: 30,
          }),
        ],
        closingRates: [makeRate('USD', 'EUR', 950_000n)],
        options: { strictHistoricalCostCap: true },
      });
      expect(strictShortTerm.evaluations[0].ruleApplied).toBe(
        'HGB_256A_STRICT_CAP_GAIN_SUPPRESSED',
      );
      expect(strictShortTerm.evaluations[0].recognizedDeltaMinor).toBe(0n);
      expect(strictShortTerm.evaluations[0].suppressedGainMinor).toBe(5_000n);
    });

    it('fails closed when RECEIVABLE/PAYABLE under HGB_256A omits both remainingTermDays and maturityDate', () => {
      expect(() =>
        service.computeRevaluation({
          tenantId: TENANT_A,
          companyId: COMPANY_A,
          functionalCurrency: 'EUR',
          periodEndDate: PERIOD_END,
          voucherNumberPrefix: 'FXR',
          policy: DE_PACK_EXTENSION_2027.fxValuation,
          accounts: ACCOUNTS,
          items: [
            makeItem({
              itemId: 'AR-NO-TERM',
              remainingTermDays: undefined,
              maturityDate: undefined,
            }),
          ],
          closingRates: [makeRate('USD', 'EUR', 950_000n)],
        }),
      ).toThrow(BadRequestException);
    });

    it('treats past-due items (negative remainingTermDays) as short-term under HGB_256A', () => {
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [makeItem({ remainingTermDays: -15 })],
        closingRates: [makeRate('USD', 'EUR', 950_000n)],
      });
      expect(result.evaluations[0].isShortTerm).toBe(true);
      expect(result.evaluations[0].ruleApplied).toBe('HGB_256A_S2_SHORT_TERM_GAIN');
    });
  });

  describe('IFRS_IAS21 symmetric MTM & Day-1 reversal control', () => {
    const { tenantScope } = createFakeTenantScope();
    const service = new FxRevaluationService(tenantScope);

    it('recognizes both long-term unrealized gains and losses symmetrically with no reversal when disabled', () => {
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'MYR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'IFRS-FX',
        policy: MY_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [
          makeItem({
            itemId: 'AR-LT-IFRS-GAIN',
            currencyCode: 'EUR',
            openForeignMinor: 100_000n, // EUR 1,000.00
            carryingFunctionalMinor: 470_000n, // MYR 4,700.00
            remainingTermDays: 900,
          }),
          makeItem({
            itemId: 'AP-LT-IFRS-LOSS',
            itemType: 'PAYABLE',
            accountCode: '3300',
            currencyCode: 'JPY',
            openForeignMinor: 100_000n, // JPY 100,000
            carryingFunctionalMinor: 300_000n, // MYR 3,000.00
            remainingTermDays: 900,
          }),
          makeItem({
            itemId: 'AR-SAME-CCY',
            currencyCode: 'MYR',
            openForeignMinor: 50_000n,
            carryingFunctionalMinor: 50_000n,
          }),
        ],
        closingRates: [
          makeRate('EUR', 'MYR', 4_850_000n), // 1,000 EUR = 4,850 MYR (+150.00 gain)
          makeRate('JPY', 'MYR', 31_000n), // 100,000 JPY = 3,100 MYR (-100.00 loss on AP)
        ],
      });

      expect(result.standard).toBe('IFRS_IAS21');
      expect(result.dayOneAutoReversal).toBe(false);
      expect(result.nextPeriodStartDate).toBeNull();
      expect(result.reversalVoucher).toBeNull();

      expect(result.evaluations[0].ruleApplied).toBe('IFRS_IAS21_SYMMETRIC_GAIN');
      expect(result.evaluations[0].recognizedDeltaMinor).toBe(15_000n);

      expect(result.evaluations[1].ruleApplied).toBe('IFRS_IAS21_SYMMETRIC_LOSS');
      expect(result.evaluations[1].recognizedDeltaMinor).toBe(-10_000n);

      expect(result.evaluations[2].ruleApplied).toBe('SAME_CURRENCY_SKIPPED');

      expect(result.summary.evaluatedItemCount).toBe(3);
      expect(result.summary.adjustedItemCount).toBe(2);
      expect(result.summary.skippedItemCount).toBe(1);
      expect(result.summary.totalRecognizedGainMinor).toBe(15_000n);
      expect(result.summary.totalRecognizedLossMinor).toBe(10_000n);
      expect(result.summary.netPnlImpactMinor).toBe(5_000n);

      expect(result.revaluationVoucher).not.toBeNull();
      assertVoucherBalanced(result.revaluationVoucher!);
    });

    it('proves net combined account balances across Period-End + Day-1 reversal equal 0n', () => {
      const policy: FxValuationPolicy2027 = {
        ...MY_PACK_EXTENSION_2027.fxValuation,
        dayOneAutoReversal: true,
      };
      const result = service.computeRevaluation({
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: '2028-02-28',
        voucherNumberPrefix: 'FXR',
        policy,
        accounts: ACCOUNTS,
        items: [
          makeItem({ itemId: 'AR-1', openForeignMinor: 100_000n, carryingFunctionalMinor: 90_000n }),
          makeItem({
            itemId: 'AP-1',
            itemType: 'PAYABLE',
            accountCode: '3300',
            openForeignMinor: 40_000n,
            carryingFunctionalMinor: 39_000n,
          }),
        ],
        closingRates: [makeRate('USD', 'EUR', 950_000n, { asOfDate: '2028-02-28' })],
      });

      expect(result.reversalVoucher!.effectiveDate).toBe('2028-02-29'); // leap year check
      expect(addOneCalendarDay('2028-02-29')).toBe('2028-03-01');

      const netByAccount = new Map<string, bigint>();
      for (const line of [
        ...result.revaluationVoucher!.lines,
        ...result.reversalVoucher!.lines,
      ]) {
        const current = netByAccount.get(line.accountCode) ?? 0n;
        netByAccount.set(line.accountCode, current + line.debitMinor - line.creditMinor);
      }
      for (const [, net] of netByAccount) {
        expect(net).toBe(0n);
      }
    });
  });

  describe('Fail-closed guards & TenantScope idempotency', () => {
    it('rejects invalid tenantId, cross-tenant items/rates, cross-company items, missing rates, and invalid dates', () => {
      const { tenantScope } = createFakeTenantScope();
      const service = new FxRevaluationService(tenantScope);
      const base = {
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
        items: [makeItem()],
        closingRates: [makeRate('USD', 'EUR', 950_000n)],
      };

      expect(() => service.computeRevaluation({ ...base, tenantId: 'not-a-uuid' })).toThrow(
        BadRequestException,
      );
      expect(() =>
        service.computeRevaluation({ ...base, items: [makeItem({ tenantId: TENANT_B })] }),
      ).toThrow(ForbiddenException);
      expect(() =>
        service.computeRevaluation({
          ...base,
          closingRates: [makeRate('USD', 'EUR', 950_000n, { tenantId: TENANT_B })],
        }),
      ).toThrow(ForbiddenException);
      expect(() =>
        service.computeRevaluation({ ...base, items: [makeItem({ companyId: 'OTHER-CO' })] }),
      ).toThrow(ForbiddenException);
      expect(() => service.computeRevaluation({ ...base, closingRates: [] })).toThrow(
        BadRequestException,
      );
      expect(() =>
        service.computeRevaluation({ ...base, periodEndDate: '2027-02-30' }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.computeRevaluation({ ...base, nextPeriodStartDate: '2027-12-31' }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.computeRevaluation({ ...base, items: [makeItem(), makeItem()] }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.computeRevaluation({
          ...base,
          closingRates: [makeRate('USD', 'EUR', 950_000n), makeRate('USD', 'EUR', 960_000n)],
        }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.computeRevaluation({
          ...base,
          closingRates: [makeRate('USD', 'EUR', 0n)],
        }),
      ).toThrow(BadRequestException);
    });

    it('runs inside TenantScope.within, replays identical idempotencyKey, and returns 409 on payload mismatch', async () => {
      const { tenantScope, fakeManager, calls } = createFakeTenantScope();
      const stored = new Map<string, FxRevaluationRunRecord>();
      const dataPort: FxRevaluationDataPort = {
        loadOpenMonetaryItems: jest.fn(async (manager) => {
          expect(manager).toBe(fakeManager);
          return [makeItem()];
        }),
        loadClosingRates: jest.fn(async (manager) => {
          expect(manager).toBe(fakeManager);
          return [makeRate('USD', 'EUR', 950_000n)];
        }),
        findRunByIdempotencyKey: jest.fn(async (_manager, tenantId, key) => {
          return stored.get(`${tenantId}:${key}`) ?? null;
        }),
        saveRevaluationRun: jest.fn(async (_manager, record) => {
          stored.set(`${record.tenantId}:${record.idempotencyKey}`, record);
          return record;
        }),
      };

      const service = new FxRevaluationService(tenantScope, dataPort);
      const input = {
        tenantId: TENANT_A,
        companyId: COMPANY_A,
        functionalCurrency: 'EUR',
        periodEndDate: PERIOD_END,
        voucherNumberPrefix: 'FXR',
        idempotencyKey: 'fx-reval-2027-12',
        policy: DE_PACK_EXTENSION_2027.fxValuation,
        accounts: ACCOUNTS,
      };

      const first = await service.runRevaluation(input);
      expect(first.idempotentReplay).toBe(false);
      expect(calls).toEqual([{ tenantId: TENANT_A, managerPassed: false }]);
      expect(dataPort.saveRevaluationRun).toHaveBeenCalledTimes(1);

      const replay = await service.runRevaluation(input);
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.requestFingerprint).toBe(first.requestFingerprint);
      expect(dataPort.saveRevaluationRun).toHaveBeenCalledTimes(1);

      // Same key, changed closing rate => HTTP 409 ConflictException
      await expect(
        service.runRevaluation({
          ...input,
          closingRates: [makeRate('USD', 'EUR', 990_000n)],
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('fails closed when runRevaluation is invoked without a configured data port', async () => {
      const { tenantScope } = createFakeTenantScope();
      const service = new FxRevaluationService(tenantScope);
      await expect(
        service.runRevaluation({
          tenantId: TENANT_A,
          companyId: COMPANY_A,
          functionalCurrency: 'EUR',
          periodEndDate: PERIOD_END,
          voucherNumberPrefix: 'FXR',
          idempotencyKey: 'k-1',
          policy: DE_PACK_EXTENSION_2027.fxValuation,
          accounts: ACCOUNTS,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
