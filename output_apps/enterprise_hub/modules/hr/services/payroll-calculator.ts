import { AllowanceTaxTreatment, WageTaxRegime } from '../enums/hr.enum';
import { gregorianToJalali, jalaliMonthDays } from './jalali-period';
import {
  AnnualTaxBracket,
  PayrollYearRates,
} from '../statutory/payroll-rates';

/**
 * Pure payroll engine (no I/O): one employee, one Jalali month.
 *
 * Order of operations:
 *   1. Earnings: base wage and seniority for the calendar days of the month, housing, food (بن),
 *      child and marriage allowance, contract allowances, overtime (+40%), night-shift premium
 *      (35%), holiday work (+40%), eidi. Premium percentages come from the statutory store.
 *   2. Absence: unpaid days deduct the daily share of base + seniority + housing + food.
 *   3. Insurance: gross minus child allowance, eidi and non-insurable allowances, capped at the
 *      yearly ceiling; employee, employer and unemployment shares.
 *   4. Wage tax: cumulative for the year (`cumulativeTax`) on income after the employee insurance
 *      share, exempt allowances, the non-cash ceiling and the eidi ceiling; flat allowances are
 *      taxed apart.
 *   5. Net = gross − employee insurance − wage tax − other deductions.
 *
 * All results are whole rials. Money times a legal rate is exact (`applyRate`), never floating.
 */
export interface PayrollAllowance {
  title: string;
  amount: number;
  insurable: boolean;
  taxTreatment: AllowanceTaxTreatment;
}

/** The employee's earlier months of the same Jalali year at this employer. */
export interface PayrollYearToDate {
  /** Months already on payroll this year. */
  months: number;
  taxableIncome: number;
  /** Tax already withheld on progressive income (flat tax excluded). */
  progressiveTax: number;
  nonCash: number;
  eidi: number;
}

export interface PayrollInput {
  rates: PayrollYearRates;
  /** Contract monthly base wage (on the statutory day basis). */
  monthlyBaseWage: number;
  housingAllowance: number;
  foodAllowance: number;
  /** Child allowance override from the contract; `null`/0 → derived from `children`. */
  childAllowanceOverride?: number | null;
  children: number;
  married?: boolean;
  /** Full years of service at the end of the period. */
  seniorityYears: number;
  /**
   * Seniority base (paye sanavat) in paye-days for this month, from `seniorityDayUnits`: each day counts
   * the years completed on that day, so a worker whose anniversary falls mid-month is paid from that
   * day. When absent the whole month is paid at `seniorityYears`.
   */
  seniorityDayUnits?: number;
  /** Calendar days of the Jalali month; defaults to the statutory day basis. */
  monthDays?: number;
  allowances?: ReadonlyArray<PayrollAllowance>;
  eidi?: number;
  overtimeHours?: number;
  /** Overtime already priced in rials (legacy single-payslip endpoint). */
  fixedOvertimeAmount?: number;
  nightHours?: number;
  holidayHours?: number;
  absenceDays?: number;
  otherDeductions?: number;
  /** Contract is subject to social-security premium. */
  insuranceSubject?: boolean;
  taxRegime?: WageTaxRegime;
  yearToDate?: PayrollYearToDate;
  /** Contract's own employee insurance rate, as a decimal string. */
  employeeInsuranceRate?: string;
}

export interface AnnualTaxBracketBigInt {
  /** Upper bound in integer minor units; null for the top marginal bracket. */
  upToMinor: bigint | null;
  rate: string;
}

export interface StatutoryExemptAllowancesBreakdown {
  /** Paid housing allowance exempt up to the statutory monthly ceiling. */
  housingExempt: number;
  /** Paid food allowance exempt up to the statutory monthly ceiling. */
  foodExempt: number;
  /** Child allowance exempt up to the statutory per-child ceiling. */
  childExempt: number;
  /** Family / marriage allowance exempt up to the statutory ceiling. */
  familyExempt: number;
  /** Sum of the four statutory exempt allowances. */
  totalExempt: number;
  /** Amounts paid above statutory ceilings that remain taxable welfare. */
  excessTaxableWelfare: number;
  /** Contractual progressive discretionary welfare allowance lines. */
  discretionaryWelfareLines: number;
  /** Total taxable discretionary welfare (excess over caps plus progressive lines). */
  taxableDiscretionaryWelfare: number;
}

export interface PayrollResult {
  baseWage: number;
  seniorityAmount: number;
  housingAllowance: number;
  foodAllowance: number;
  childAllowance: number;
  marriageAllowance: number;
  allowancesTotal: number;
  allowanceLines: PayrollAllowance[];
  eidiAmount: number;
  nonCashAmount: number;
  hourlyWage: number;
  overtimeAmount: number;
  nightShiftAmount: number;
  holidayAmount: number;
  absenceDeduction: number;
  grossPay: number;
  insurableWage: number;
  employeeInsurance: number;
  employerInsurance: number;
  unemploymentInsurance: number;
  /** Breakdown of the 4 statutory exempt allowances vs taxable discretionary welfare. */
  statutoryExemptAllowances: StatutoryExemptAllowancesBreakdown;
  /** Discretionary welfare above statutory caps and progressive allowance lines. */
  taxableDiscretionaryWelfare: number;
  /** Income of this month that joins the cumulative progressive base. */
  taxableIncome: number;
  /** Withheld this month: progressive plus flat. */
  incomeTax: number;
  flatTax: number;
  otherDeductions: number;
  netPay: number;
  monthDays: number;
  /** Paid days in the month (calendar days − absence), used by the insurance list. */
  workDays: number;
  /** Daily wage (base + seniority) / days, used by the insurance list. */
  dailyWage: number;
}

const rial = (value: number): number => Math.round(value);

const nonNegative = (value: number | undefined): number =>
  Math.max(0, Number(value ?? 0) || 0);

const RATE_SCALE = 1_000_000n;

/** Decimal string → parts per million, exactly. */
function ratePpm(rate: string): bigint {
  const [whole, fraction = ''] = rate.split('.');
  return (
    BigInt(whole) * RATE_SCALE +
    BigInt(fraction.padEnd(6, '0').slice(0, 6))
  );
}

/** a / b rounded half up, for non-negative a and positive b. */
const divideHalfUp = (a: bigint, b: bigint): bigint => (2n * a + b) / (2n * b);

/** Whole rials × a decimal-string rate, rounded half up, without floating point. */
export function applyRate(amount: number, rate: string): number {
  return Number(divideHalfUp(BigInt(rial(amount)) * ratePpm(rate), RATE_SCALE));
}

/**
 * Cumulative progressive wage tax in pure BigInt arithmetic.
 * Annual brackets are scaled by months / 12 before dividing half-up so no remainder is lost.
 * Pass `scale = 1n` when `cumulativeIncome` is in whole rials, or `100n` when in ×100 minor units.
 */
export function evaluateWageTaxBracketsBigInt(
  cumulativeIncome: bigint,
  months: number,
  brackets: ReadonlyArray<AnnualTaxBracket | AnnualTaxBracketBigInt>,
  scale = 1n,
): bigint {
  if (cumulativeIncome <= 0n || months <= 0) {
    return 0n;
  }
  const income12 = cumulativeIncome * 12n;
  const m = BigInt(months);
  let lower = 0n;
  let due = 0n;
  for (const band of brackets) {
    const bandUpTo =
      'upToMinor' in band
        ? band.upToMinor
        : band.upTo === null
          ? null
          : BigInt(band.upTo) * scale;
    const upper = bandUpTo === null ? null : bandUpTo * m;
    const top = upper === null || income12 < upper ? income12 : upper;
    if (top > lower) {
      due += (top - lower) * ratePpm(band.rate);
    }
    if (upper === null) {
      break;
    }
    lower = upper;
  }
  return divideHalfUp(due, 12n * RATE_SCALE);
}

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * Separates the four statutory tax-exempt allowances (housing, food, child, family/marriage)
 * from taxable discretionary welfare (excess above statutory caps plus PROGRESSIVE allowance lines).
 *
 * Housing and food are prorated for unpaid `absenceDays` (matching `calculatePayroll`'s
 * `absenceDeduction`), whereas child and marriage allowances are fixed monthly statutory amounts
 * that are not deducted for absences.
 */
export function separateStatutoryAllowances(params: {
  rates: PayrollYearRates;
  housingAllowance: number;
  foodAllowance: number;
  childAllowance: number;
  marriageAllowance: number;
  childrenCount: number;
  hasChildOverride: boolean;
  absenceDays: number;
  basis: number;
  allowanceLines: ReadonlyArray<PayrollAllowance>;
}): StatutoryExemptAllowancesBreakdown {
  const {
    rates,
    housingAllowance,
    foodAllowance,
    childAllowance,
    marriageAllowance,
    childrenCount,
    hasChildOverride,
    absenceDays,
    basis,
    allowanceLines,
  } = params;
  if (basis <= 0) {
    throw new RangeError('payrollMonthDays basis must be positive');
  }
  const housingBig = BigInt(rial(nonNegative(housingAllowance)));
  const foodBig = BigInt(rial(nonNegative(foodAllowance)));
  const absBig = BigInt(Math.max(0, Math.trunc(absenceDays)));
  const basisBig = BigInt(Math.trunc(basis));
  const housingDedBig = absBig > 0n ? divideHalfUp(housingBig * absBig, basisBig) : 0n;
  const foodDedBig = absBig > 0n ? divideHalfUp(foodBig * absBig, basisBig) : 0n;
  const housingPaidBig = housingBig > housingDedBig ? housingBig - housingDedBig : 0n;
  const foodPaidBig = foodBig > foodDedBig ? foodBig - foodDedBig : 0n;

  // Both paid amounts and PayrollYearRates statutory caps are in whole rials (not ×100 minor units).
  const housingExemptBig = minBigInt(housingPaidBig, BigInt(rial(nonNegative(rates.housingAllowance))));
  const foodExemptBig = minBigInt(foodPaidBig, BigInt(rial(nonNegative(rates.foodAllowance))));
  const eligibleChildren = hasChildOverride ? Math.max(childrenCount, 1) : childrenCount;
  const childCapBig =
    BigInt(Math.max(0, eligibleChildren)) * BigInt(rial(nonNegative(rates.childAllowancePerChild)));
  const childPaidBig = BigInt(rial(nonNegative(childAllowance)));
  const marriagePaidBig = BigInt(rial(nonNegative(marriageAllowance)));
  const childExemptBig = minBigInt(childPaidBig, childCapBig);
  const familyExemptBig = minBigInt(marriagePaidBig, BigInt(rial(nonNegative(rates.marriageAllowance))));
  const totalExemptBig = housingExemptBig + foodExemptBig + childExemptBig + familyExemptBig;
  const excessTaxableWelfareBig =
    housingPaidBig -
    housingExemptBig +
    (foodPaidBig - foodExemptBig) +
    (childPaidBig - childExemptBig) +
    (marriagePaidBig - familyExemptBig);
  const discretionaryWelfareLinesBig = allowanceLines
    .filter((line) => line.taxTreatment === AllowanceTaxTreatment.PROGRESSIVE)
    .reduce((sum, line) => sum + BigInt(rial(nonNegative(line.amount))), 0n);
  return {
    housingExempt: safeRialInt(housingExemptBig),
    foodExempt: safeRialInt(foodExemptBig),
    childExempt: safeRialInt(childExemptBig),
    familyExempt: safeRialInt(familyExemptBig),
    totalExempt: safeRialInt(totalExemptBig),
    excessTaxableWelfare: safeRialInt(excessTaxableWelfareBig),
    discretionaryWelfareLines: safeRialInt(discretionaryWelfareLinesBig),
    taxableDiscretionaryWelfare: safeRialInt(excessTaxableWelfareBig + discretionaryWelfareLinesBig),
  };
}

function safeRialInt(v: bigint): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('Monetary rial value exceeds safe integer range');
  }
  return Number(v);
}

/**
 * Tax due on cumulative income after `months` months: each annual band scaled to m/12, as in the
 * research report's formula. Twelve is multiplied through so no fraction of a rial is ever lost.
 */
export function cumulativeBandTax(
  cumulativeIncome: number,
  months: number,
  brackets: ReadonlyArray<AnnualTaxBracket>,
): number {
  // cumulativeIncome and AnnualTaxBracket.upTo are both in whole rials, so scale is 1n.
  const due = evaluateWageTaxBracketsBigInt(
    BigInt(rial(cumulativeIncome)),
    months,
    brackets,
    1n,
  );
  return safeRialInt(due);
}

/** This month's withholding: tax due to date less tax already withheld, never negative. */
export function cumulativeTax(
  cumulativeIncome: number,
  months: number,
  brackets: ReadonlyArray<AnnualTaxBracket>,
  alreadyWithheld: number,
): number {
  return Math.max(
    0,
    cumulativeBandTax(cumulativeIncome, months, brackets) - alreadyWithheld,
  );
}

/** Flat regime: one rate above the exemption (first band), with the same cumulative mechanics. */
function flatRegimeBrackets(
  brackets: ReadonlyArray<AnnualTaxBracket>,
  rate: string,
): AnnualTaxBracket[] {
  return [brackets[0], { upTo: null, rate }];
}

function requireFlatRate(rates: PayrollYearRates): string {
  if (rates.flatTaxRate === null) {
    throw new Error(`wage_flat_tax_rate is not configured for ${rates.year}`);
  }
  return rates.flatTaxRate;
}

export function calculatePayroll(input: PayrollInput): PayrollResult {
  const { rates } = input;
  const basis = rates.payrollMonthDays;
  const monthDays = input.monthDays ?? basis;

  const monthlyBase = nonNegative(input.monthlyBaseWage);
  const seniorityMonthly =
    Math.floor(nonNegative(input.seniorityYears)) * rates.seniorityPerYear;
  const baseWage = rial((monthlyBase * monthDays) / basis);
  const seniorityAmount =
    input.seniorityDayUnits === undefined
      ? rial((seniorityMonthly * monthDays) / basis)
      : rial(
          Math.floor(nonNegative(input.seniorityDayUnits)) *
            (rates.seniorityPerYear / basis),
        );
  const housingAllowance = rial(nonNegative(input.housingAllowance));
  const foodAllowance = rial(nonNegative(input.foodAllowance));
  const override = nonNegative(input.childAllowanceOverride ?? 0);
  const childAllowance = rial(
    override > 0
      ? override
      : Math.floor(nonNegative(input.children)) * rates.childAllowancePerChild,
  );
  const marriageAllowance = input.married ? rates.marriageAllowance : 0;

  const allowanceLines = (input.allowances ?? []).map((line) => ({
    ...line,
    amount: rial(nonNegative(line.amount)),
  }));
  const sumLines = (keep: (line: PayrollAllowance) => boolean): number =>
    allowanceLines.filter(keep).reduce((sum, line) => sum + line.amount, 0);
  const allowancesTotal = sumLines(() => true);
  const eidiAmount = rial(nonNegative(input.eidi));

  const hourlyBase = (monthlyBase + seniorityMonthly) / rates.monthlyWorkHours;
  const overtimeAmount = rial(
    nonNegative(input.overtimeHours) *
      hourlyBase *
      (1 + rates.overtimePremium) +
      nonNegative(input.fixedOvertimeAmount),
  );
  const nightShiftAmount = rial(
    nonNegative(input.nightHours) * hourlyBase * rates.nightShiftPremium,
  );
  const holidayAmount = rial(
    nonNegative(input.holidayHours) * hourlyBase * (1 + rates.holidayPremium),
  );

  const absenceDays = Math.min(monthDays, nonNegative(input.absenceDays));
  const absenceDeduction = rial(
    ((monthlyBase + seniorityMonthly + housingAllowance + foodAllowance) /
      basis) *
      absenceDays,
  );

  const grossPay = rial(
    baseWage +
      seniorityAmount +
      housingAllowance +
      foodAllowance +
      childAllowance +
      marriageAllowance +
      allowancesTotal +
      eidiAmount +
      overtimeAmount +
      nightShiftAmount +
      holidayAmount -
      absenceDeduction,
  );

  const insuranceSubject = input.insuranceSubject ?? true;
  const nonInsurable =
    childAllowance + eidiAmount + sumLines((line) => !line.insurable);
  const insurableWage = insuranceSubject
    ? rial(
        Math.min(
          Math.max(0, grossPay - nonInsurable),
          rates.maxInsurableMonthlyWage,
        ),
      )
    : 0;
  const { insuranceRates } = rates;
  const employeeInsurance = applyRate(
    insurableWage,
    input.employeeInsuranceRate ?? insuranceRates.employee,
  );
  const employerInsurance = applyRate(insurableWage, insuranceRates.employer);
  const unemploymentInsurance = applyRate(
    insurableWage,
    insuranceRates.unemployment,
  );

  const ytd: PayrollYearToDate = input.yearToDate ?? {
    months: 0,
    taxableIncome: 0,
    progressiveTax: 0,
    nonCash: 0,
    eidi: 0,
  };
  const flatBase = sumLines((l) => l.taxTreatment === AllowanceTaxTreatment.FLAT);
  const exemptBase = sumLines((l) => l.taxTreatment === AllowanceTaxTreatment.EXEMPT);
  const nonCashAmount = sumLines(
    (l) => l.taxTreatment === AllowanceTaxTreatment.NON_CASH,
  );
  const remaining = (ceiling: number | null, used: number): number =>
    Math.max(0, (ceiling ?? 0) - used);
  const nonCashExempt = Math.min(
    nonCashAmount,
    remaining(rates.nonCashExemptAnnual, ytd.nonCash),
  );
  const eidiExempt = Math.min(
    eidiAmount,
    remaining(rates.eidiExemptCeiling, ytd.eidi),
  );
  const statutoryExemptAllowances = separateStatutoryAllowances({
    rates,
    housingAllowance,
    foodAllowance,
    childAllowance,
    marriageAllowance,
    childrenCount: Math.floor(nonNegative(input.children)),
    hasChildOverride: override > 0,
    absenceDays,
    basis,
    allowanceLines,
  });

  const taxableIncome = Math.max(
    0,
    grossPay -
      employeeInsurance -
      flatBase -
      exemptBase -
      statutoryExemptAllowances.totalExempt -
      nonCashExempt -
      eidiExempt,
  );
  const months = ytd.months + 1;
  const flatRegime = input.taxRegime === WageTaxRegime.FLAT;
  const progressive = cumulativeTax(
    ytd.taxableIncome + taxableIncome,
    months,
    flatRegime
      ? flatRegimeBrackets(rates.annualTaxBrackets, requireFlatRate(rates))
      : rates.annualTaxBrackets,
    ytd.progressiveTax,
  );
  const flatTax =
    flatBase > 0 ? applyRate(flatBase, requireFlatRate(rates)) : 0;
  const incomeTax = progressive + flatTax;
  const otherDeductions = rial(nonNegative(input.otherDeductions));
  const netPay = grossPay - employeeInsurance - incomeTax - otherDeductions;

  return {
    baseWage,
    seniorityAmount,
    housingAllowance,
    foodAllowance,
    childAllowance,
    marriageAllowance,
    allowancesTotal,
    allowanceLines,
    eidiAmount,
    nonCashAmount,
    hourlyWage: rial(hourlyBase),
    overtimeAmount,
    nightShiftAmount,
    holidayAmount,
    absenceDeduction,
    grossPay,
    insurableWage,
    employeeInsurance,
    employerInsurance,
    unemploymentInsurance,
    statutoryExemptAllowances,
    taxableDiscretionaryWelfare: statutoryExemptAllowances.taxableDiscretionaryWelfare,
    taxableIncome,
    incomeTax,
    flatTax,
    otherDeductions,
    netPay,
    monthDays,
    workDays: monthDays - absenceDays,
    dailyWage: rial((baseWage + seniorityAmount) / monthDays),
  };
}
/** Year-to-date figures from an employee's issued payslips of earlier months. */
export function yearToDateOf(
  slips: ReadonlyArray<{
    taxableIncome: number;
    incomeTax: number;
    flatTax: number;
    nonCashAmount: number;
    eidiAmount: number;
  }>,
): PayrollYearToDate {
  const sum = (value: (slip: (typeof slips)[number]) => number): number =>
    slips.reduce((total, slip) => total + Number(value(slip) ?? 0), 0);
  return {
    months: slips.length,
    taxableIncome: sum((slip) => slip.taxableIncome),
    progressiveTax: sum((slip) => slip.incomeTax) - sum((slip) => slip.flatTax),
    nonCash: sum((slip) => slip.nonCashAmount),
    eidi: sum((slip) => slip.eidiAmount),
  };
}

/**
 * Paye-days of seniority base inside one Jalali month. The 1405 circular 6682 art. 2 pays the daily base
 * once a worker has one year of service or one year has passed since the last base was received, so
 * each completed Jalali year adds one base. Counted per day; Jalali anniversaries, not Gregorian.
 */
export function seniorityDayUnits(
  hireDate: string | null | undefined,
  year: number,
  month: number,
): number {
  const hire = gregorianToJalali(hireDate);
  if (!hire) {
    return 0;
  }
  let units = 0;
  const days = jalaliMonthDays(year, month);
  for (let day = 1; day <= days; day += 1) {
    // A 30 Esfand hire date has no anniversary in a 29-day Esfand: it falls on the last day.
    const anniversaryDay = hire.jm === month ? Math.min(hire.jd, days) : hire.jd;
    const beforeAnniversary =
      month < hire.jm || (month === hire.jm && day < anniversaryDay);
    const completed = year - hire.jy - (beforeAnniversary ? 1 : 0);
    units += Math.max(0, completed);
  }
  return units;
}

/**
 * Full years of service from `hireDate` (ISO Gregorian) to `periodEnd`
 * (ISO Gregorian). Returns 0 for missing or future hire dates.
 */
export function serviceYears(
  hireDate: string | null | undefined,
  periodEnd: Date,
): number {
  if (!hireDate) {
    return 0;
  }
  const hire = new Date(`${hireDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(hire.getTime()) || hire > periodEnd) {
    return 0;
  }
  let years = periodEnd.getUTCFullYear() - hire.getUTCFullYear();
  const anniversary = new Date(hire);
  anniversary.setUTCFullYear(hire.getUTCFullYear() + years);
  if (anniversary > periodEnd) {
    years -= 1;
  }
  return Math.max(0, years);
}
