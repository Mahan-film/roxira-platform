import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ChartOfAccountEntity } from '../accounting/entities/chart-of-account.entity';
import { AccountType } from '../accounting/enums/accounting.enum';
import { calculatePayroll } from '../hr/services/payroll-calculator';
import { seededRates } from '../hr/statutory/__fixtures__/seeded-rates';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';
import { EffectiveTieOutConfigRegistry } from './analysis/effective-tie-out-config.registry';
import { ImportTieOutEngine } from './analysis/import-tie-out.engine';
import {
  assertOpeningBalanceEquityZeroed,
  mergeMidYearYtdCarryIn,
  verify7StepOpeningBalanceCutover,
} from './analysis/opening-balance-cutover.guard';
import { NormalisedRecord } from './registry/import-registry.types';

const row = (rowNumber: number, accountCode: string, debit: string, credit: string): NormalisedRecord => ({
  rowNumber,
  values: { accountCode, debit, credit },
});

describePg('Opening equity zeroing & mid-year YTD payroll carry-in (roxira_app)', () => {
  let testDb: TestDatabaseContext;

  beforeAll(async () => {
    testDb = await createTestDatabase('opening_cutover');
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('enforces 0n opening equity lock under roxira_app RLS and passes when 3030 nets to zero', async () => {
    await testDb.scope.run(T1, async (em) => {
      const repo = em.getRepository(ChartOfAccountEntity);
      await repo.save(
        repo.create({
          tenantId: T1,
          code: '3030',
          name: 'Opening Balance Equity',
          accountType: AccountType.EQUITY,
        }),
      );
      await repo.save(
        repo.create({
          tenantId: T1,
          code: '1010',
          name: 'Cash',
          accountType: AccountType.ASSET,
        }),
      );
    });

    const t2Visible = await testDb.scope.run(T2, async (em) =>
      em.getRepository(ChartOfAccountEntity).count({ where: { code: '3030' } }),
    );
    expect(t2Visible).toBe(0);

    const tieOut = new ImportTieOutEngine(new EffectiveTieOutConfigRegistry());
    const unzeroedRecords: NormalisedRecord[] = [
      row(1, '1010', '5000000', '0'),
      row(2, '3030', '0', '5000000'),
    ];
    expect(() => assertOpeningBalanceEquityZeroed(unzeroedRecords)).toThrow(ConflictException);
    expect(() =>
      verify7StepOpeningBalanceCutover({
        coaCount: 2,
        partiesCount: 1,
        openingStockReady: true,
        arSubledgerReady: true,
        apSubledgerReady: true,
        openingRecords: unzeroedRecords,
      }),
    ).toThrow(ConflictException);

    const blockedSummary = tieOut.evaluateTieOuts({
      recordsByEntity: new Map([['accounting-opening-balances', unzeroedRecords]]),
      requireOpeningEquityZeroed: true,
    });
    expect(blockedSummary.passed).toBe(false);
    expect(() => tieOut.assertTieOut(blockedSummary)).toThrow(ConflictException);

    const zeroedRecords: NormalisedRecord[] = [
      row(1, '1010', '5000000', '0'),
      row(2, '3030', '0', '5000000'),
      row(3, '3030', '5000000', '0'),
      row(4, '3010', '0', '5000000'),
    ];
    expect(assertOpeningBalanceEquityZeroed(zeroedRecords)).toBe(0n);
    const result = verify7StepOpeningBalanceCutover({
      coaCount: 2,
      partiesCount: 1,
      openingStockReady: true,
      arSubledgerReady: true,
      apSubledgerReady: true,
      openingRecords: zeroedRecords,
    });
    expect(result.passed).toBe(true);
    expect(result.openingEquityBalanceMinor).toBe(0n);

    const rialFallbackRecords: NormalisedRecord[] = [
      { rowNumber: 1, values: { accountCode: '1010', debit: 0, debitRial: '5000000', credit: '', creditRial: '0' } },
      { rowNumber: 2, values: { accountCode: '3030', debit: '', debitRial: '0', credit: 0, creditRial: '5000000' } },
    ];
    expect(() => assertOpeningBalanceEquityZeroed(rialFallbackRecords)).toThrow(ConflictException);

    const unbalancedVoucherRecords: NormalisedRecord[] = [
      row(1, '1010', '5000000', '0'),
      row(2, '3030', '5000000', '5000000'),
    ];
    expect(() =>
      verify7StepOpeningBalanceCutover({
        coaCount: 2,
        partiesCount: 1,
        openingStockReady: true,
        arSubledgerReady: true,
        apSubledgerReady: true,
        openingRecords: unbalancedVoucherRecords,
      }),
    ).toThrow(ConflictException);
  });

  it('merges mid-year prior YTD carry-in with post-cutover payslips and rejects invalid inputs', () => {
    const priorYtd = {
      months: 6,
      taxableIncome: 3_000_000_000,
      progressiveTax: 180_000_000,
      nonCash: 30_000_000,
      eidi: 0,
    };
    const month7 = calculatePayroll({
      rates: seededRates(1405),
      monthlyBaseWage: 500_000_000,
      housingAllowance: 30_000_000,
      foodAllowance: 22_000_000,
      children: 0,
      seniorityYears: 0,
      yearToDate: priorYtd,
    });
    const combined = mergeMidYearYtdCarryIn(priorYtd, [
      {
        taxableIncome: month7.taxableIncome,
        incomeTax: month7.incomeTax,
        flatTax: month7.flatTax,
        nonCashAmount: 0,
        eidiAmount: 0,
      },
    ]);
    expect(combined.months).toBe(7);
    expect(combined.taxableIncome).toBe(priorYtd.taxableIncome + month7.taxableIncome);
    expect(combined.progressiveTax).toBe(
      priorYtd.progressiveTax + (month7.incomeTax - month7.flatTax),
    );
    expect(() =>
      mergeMidYearYtdCarryIn({ ...priorYtd, taxableIncome: -1 }, []),
    ).toThrow(BadRequestException);
    expect(() =>
      mergeMidYearYtdCarryIn({ ...priorYtd, months: -1 }, []),
    ).toThrow(/months cannot be negative/);
    expect(() =>
      mergeMidYearYtdCarryIn({ ...priorYtd, months: 13 }, []),
    ).toThrow(BadRequestException);
  });
});
