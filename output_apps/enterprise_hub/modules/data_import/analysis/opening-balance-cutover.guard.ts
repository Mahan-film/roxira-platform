import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PayrollYearToDate } from '../../hr/services/payroll-calculator';
import { yearToDateOf } from '../../hr/services/payroll-calculator';
import { NormalisedRecord } from '../registry/import-registry.types';
import { parseMoneyValue } from './import-tie-out.engine';

export const OPENING_EQUITY_DEFAULT_CODES = ['3030', '3199'] as const;

export type OpeningCutoverStepKey =
  | 'coa'
  | 'parties'
  | 'openingStock'
  | 'arSubledger'
  | 'apSubledger'
  | 'openingBalanceVoucher'
  | 'openingEquityZeroed';

export interface OpeningCutoverInput {
  coaCount: number;
  partiesCount: number;
  openingStockReady: boolean;
  arSubledgerReady: boolean;
  apSubledgerReady: boolean;
  openingRecords: NormalisedRecord[];
  currency?: string;
  equityAccountCodes?: readonly string[];
}

export interface OpeningCutoverResult {
  passed: boolean;
  steps: Record<OpeningCutoverStepKey, boolean>;
  openingEquityBalanceMinor: bigint;
}

function readOpeningAccountCode(record: NormalisedRecord): string {
  return String(
    record.values.accountCode ??
      record.values.code ??
      record.values.account_code ??
      '',
  ).trim();
}

export function computeOpeningEquityBalanceMinor(
  openingRecords: NormalisedRecord[],
  options?: { currency?: string; equityAccountCodes?: readonly string[] },
): bigint {
  const currency = (options?.currency ?? 'IRR').trim().toUpperCase();
  const codes = new Set(
    (options?.equityAccountCodes ?? OPENING_EQUITY_DEFAULT_CODES).map((c) =>
      c.trim(),
    ),
  );
  let netMinor = 0n;
  for (const record of openingRecords) {
    const code = readOpeningAccountCode(record);
    if (!code || !codes.has(code)) continue;
    const debitCol = record.values.debit !== undefined ? 'debit' : 'debitRial';
    const creditCol =
      record.values.credit !== undefined ? 'credit' : 'creditRial';
    const debitRaw = record.values.debit ?? record.values.debitRial ?? 0;
    const creditRaw = record.values.credit ?? record.values.creditRial ?? 0;
    const debit =
      debitRaw !== null && debitRaw !== undefined && debitRaw !== ''
        ? parseMoneyValue(debitRaw as number | string, currency, {
            column: debitCol,
            rowNumber: record.rowNumber,
          })
        : 0n;
    const credit =
      creditRaw !== null && creditRaw !== undefined && creditRaw !== ''
        ? parseMoneyValue(creditRaw as number | string, currency, {
            column: creditCol,
            rowNumber: record.rowNumber,
          })
        : 0n;
    netMinor += credit - debit;
  }
  return netMinor;
}

export function assertOpeningBalanceEquityZeroed(
  openingRecords: NormalisedRecord[],
  options?: { currency?: string; equityAccountCodes?: readonly string[] },
): bigint {
  const balanceMinor = computeOpeningEquityBalanceMinor(openingRecords, options);
  if (balanceMinor !== 0n) {
    throw new ConflictException({
      code: 'OPENING_EQUITY_NOT_ZEROED',
      message: `Opening balance equity must net to zero before cutover lock (remaining minor units: ${balanceMinor.toString()}).`,
      remainingMinor: balanceMinor.toString(),
    });
  }
  return 0n;
}

export function verify7StepOpeningBalanceCutover(
  input: OpeningCutoverInput,
): OpeningCutoverResult {
  const openingEquityBalanceMinor = computeOpeningEquityBalanceMinor(
    input.openingRecords,
    {
      currency: input.currency,
      equityAccountCodes: input.equityAccountCodes,
    },
  );
  const steps: Record<OpeningCutoverStepKey, boolean> = {
    coa: input.coaCount > 0,
    parties: input.partiesCount > 0,
    openingStock: input.openingStockReady,
    arSubledger: input.arSubledgerReady,
    apSubledger: input.apSubledgerReady,
    openingBalanceVoucher: input.openingRecords.length > 0,
    openingEquityZeroed: openingEquityBalanceMinor === 0n,
  };
  const failedSteps = (Object.keys(steps) as OpeningCutoverStepKey[]).filter(
    (k) => !steps[k],
  );
  if (failedSteps.length > 0) {
    throw new ConflictException({
      code: 'CUTOVER_7_STEP_INCOMPLETE',
      message: `7-step opening balance cutover blocked (${failedSteps.join(', ')}).`,
      failedSteps,
      openingEquityBalanceMinor: openingEquityBalanceMinor.toString(),
    });
  }
  return { passed: true, steps, openingEquityBalanceMinor };
}

export function mergeMidYearYtdCarryIn(
  priorYtd: PayrollYearToDate,
  postCutoverSlips: ReadonlyArray<{
    taxableIncome: number;
    incomeTax: number;
    flatTax: number;
    nonCashAmount: number;
    eidiAmount: number;
  }>,
): PayrollYearToDate {
  const fields: Array<[keyof PayrollYearToDate, number]> = [
    ['months', priorYtd.months],
    ['taxableIncome', priorYtd.taxableIncome],
    ['progressiveTax', priorYtd.progressiveTax],
    ['nonCash', priorYtd.nonCash],
    ['eidi', priorYtd.eidi],
  ];
  for (const [field, value] of fields) {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new BadRequestException(
        `Invalid YTD carry-in field "${field}": ${String(value)}`,
      );
    }
  }
  if (priorYtd.months > 12) {
    throw new BadRequestException(
      `Invalid YTD carry-in months: ${priorYtd.months}`,
    );
  }
  const post = yearToDateOf(postCutoverSlips);
  return {
    months: priorYtd.months + post.months,
    taxableIncome: priorYtd.taxableIncome + post.taxableIncome,
    progressiveTax: priorYtd.progressiveTax + post.progressiveTax,
    nonCash: priorYtd.nonCash + post.nonCash,
    eidi: priorYtd.eidi + post.eidi,
  };
}
