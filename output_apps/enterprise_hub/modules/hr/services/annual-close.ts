/**
 * Annual payroll close (HR-CLOSE-01, #373).
 *
 * Pure aggregation, reconciliation, close-readiness checks, and WP/DSK export
 * summary for a Jalali year. All monetary totals are computed in exact BigInt
 * integer rials (no float arithmetic) and reconciled against the monthly
 * payslips and payroll runs; any mismatch is reported, never silently fixed.
 */
import { PayrollRunStatus } from '../enums/hr.enum';
import {
  buildInsuranceList,
  InsuranceListFiles,
  InsuranceListWorkshop,
} from './insurance-list';
import { buildWageTaxFiles, WageTaxFiles } from './wage-tax-files';

export interface AnnualCloseRunInput {
  id: number;
  periodYear: number;
  periodMonth: number;
  status: PayrollRunStatus;
  totalGross: bigint;
  totalInsurable: bigint;
  totalEmployeeInsurance: bigint;
  totalEmployerInsurance: bigint;
  totalUnemploymentInsurance: bigint;
  totalIncomeTax: bigint;
  totalNet: bigint;
}

export interface AnnualClosePayslipInput {
  id: number;
  payrollRunId: number | null;
  periodYear: number;
  periodMonth: number;
  employeeId: number;
  nationalId: string;
  firstName: string;
  lastName: string;
  fatherName: string | null;
  birthDate: string;
  insuranceNumber: string | null;
  gender: 'MALE' | 'FEMALE';
  jobTitle: string;
  workDays: number;
  baseSalary: bigint;
  overtimeAmount: bigint;
  allowances: bigint;
  exemptAmount: bigint;
  grossPay: bigint;
  insurableWage: bigint;
  taxableIncome: bigint;
  incomeTax: bigint;
  employeeInsurance: bigint;
  employerInsurance: bigint;
  unemploymentInsurance: bigint;
  netPay: bigint;
}

export interface EmployeeAnnualWageTaxRow {
  employeeId: number;
  nationalId: string;
  fullName: string;
  monthsWorked: number;
  grossPay: bigint;
  exemptAmount: bigint;
  taxableBase: bigint;
  taxWithheld: bigint;
}

export interface EmployeeAnnualInsuranceRow {
  employeeId: number;
  nationalId: string;
  fullName: string;
  monthsWorked: number;
  insurableWage: bigint;
  employeeShare: bigint;
  employerShare: bigint;
  unemploymentShare: bigint;
}

export interface AnnualCloseReconciliation {
  ok: boolean;
  problems: string[];
  payslipGrossTotal: bigint;
  runGrossTotal: bigint;
  payslipTaxTotal: bigint;
  runTaxTotal: bigint;
  payslipEmployeeInsuranceTotal: bigint;
  runEmployeeInsuranceTotal: bigint;
  payslipEmployerInsuranceTotal: bigint;
  runEmployerInsuranceTotal: bigint;
  payslipUnemploymentInsuranceTotal: bigint;
  runUnemploymentInsuranceTotal: bigint;
}

export interface AnnualPayrollCloseSummary {
  year: number;
  canClose: boolean;
  blockingReasons: string[];
  wageTaxSummary: EmployeeAnnualWageTaxRow[];
  insuranceSummary: EmployeeAnnualInsuranceRow[];
  reconciliation: AnnualCloseReconciliation;
  wageTaxExport: WageTaxFiles;
  insuranceExport: InsuranceListFiles | null;
  unverifiedFields: string[];
  uploadReady: false;
}

export const ANNUAL_CLOSE_UNVERIFIED_FIELDS: readonly string[] = [
  'annual_wp_field_order_and_separator',
  'annual_wh_field_order_and_separator',
  'dsk_dbf_code_page_and_column_widths',
];

/**
 * Throws when a tenant attempts to mutate a payroll run belonging to a closed year.
 */
export function assertPayrollYearOpen(
  year: number,
  closedYears: ReadonlySet<number>,
): void {
  if (closedYears.has(year)) {
    throw new Error(
      `سال مالی حقوق و دستمزد ${year} بسته شده است و امکان ویرایش لیست‌های آن وجود ندارد.`,
    );
  }
}

/**
 * Builds the annual payroll close summary, reconciliation report, close-readiness
 * checks, and WP/DSK export previews for a Jalali year.
 */
export function buildAnnualPayrollCloseSummary(
  year: number,
  runs: ReadonlyArray<AnnualCloseRunInput>,
  payslips: ReadonlyArray<AnnualClosePayslipInput>,
  insuranceOptions?: { workshop: InsuranceListWorkshop; employerRatePercent: number },
): AnnualPayrollCloseSummary {
  const yearRuns = runs.filter((r) => r.periodYear === year);
  const yearPayslips = payslips.filter((p) => p.periodYear === year);

  const blockingReasons: string[] = [];
  const runByMonth = new Map<number, AnnualCloseRunInput>();
  for (const run of yearRuns) {
    runByMonth.set(run.periodMonth, run);
  }

  for (let month = 1; month <= 12; month += 1) {
    const run = runByMonth.get(month);
    if (!run) {
      blockingReasons.push(`لیست حقوق ماه ${month} سال ${year} ثبت نشده است.`);
    } else if (run.status !== PayrollRunStatus.POSTED) {
      blockingReasons.push(
        `لیست حقوق ماه ${month} سال ${year} در وضعیت ${run.status} است و نهایی (POSTED) نشده است.`,
      );
    }
  }

  const wageTaxMap = new Map<number, EmployeeAnnualWageTaxRow>();
  const insuranceMap = new Map<number, EmployeeAnnualInsuranceRow>();
  const metaMap = new Map<
    number,
    {
      firstName: string;
      lastName: string;
      fatherName: string | null;
      birthDate: string;
      insuranceNumber: string | null;
      gender: 'MALE' | 'FEMALE';
      jobTitle: string;
      workDays: number;
      baseSalary: bigint;
      overtimeAmount: bigint;
      allowances: bigint;
    }
  >();

  let payslipGrossTotal = 0n;
  let payslipTaxTotal = 0n;
  let payslipEmployeeInsuranceTotal = 0n;
  let payslipEmployerInsuranceTotal = 0n;
  let payslipUnemploymentInsuranceTotal = 0n;

  for (const p of yearPayslips) {
    payslipGrossTotal += p.grossPay;
    payslipTaxTotal += p.incomeTax;
    payslipEmployeeInsuranceTotal += p.employeeInsurance;
    payslipEmployerInsuranceTotal += p.employerInsurance;
    payslipUnemploymentInsuranceTotal += p.unemploymentInsurance;

    const fullName = `${p.firstName} ${p.lastName}`.trim();
    const wt = wageTaxMap.get(p.employeeId);
    if (wt) {
      wt.monthsWorked += 1;
      wt.grossPay += p.grossPay;
      wt.exemptAmount += p.exemptAmount;
      wt.taxableBase += p.taxableIncome;
      wt.taxWithheld += p.incomeTax;
    } else {
      wageTaxMap.set(p.employeeId, {
        employeeId: p.employeeId,
        nationalId: p.nationalId,
        fullName,
        monthsWorked: 1,
        grossPay: p.grossPay,
        exemptAmount: p.exemptAmount,
        taxableBase: p.taxableIncome,
        taxWithheld: p.incomeTax,
      });
    }

    const ins = insuranceMap.get(p.employeeId);
    if (ins) {
      ins.monthsWorked += 1;
      ins.insurableWage += p.insurableWage;
      ins.employeeShare += p.employeeInsurance;
      ins.employerShare += p.employerInsurance;
      ins.unemploymentShare += p.unemploymentInsurance;
    } else {
      insuranceMap.set(p.employeeId, {
        employeeId: p.employeeId,
        nationalId: p.nationalId,
        fullName,
        monthsWorked: 1,
        insurableWage: p.insurableWage,
        employeeShare: p.employeeInsurance,
        employerShare: p.employerInsurance,
        unemploymentShare: p.unemploymentInsurance,
      });
    }

    const meta = metaMap.get(p.employeeId);
    if (meta) {
      meta.workDays += p.workDays;
      meta.baseSalary += p.baseSalary;
      meta.overtimeAmount += p.overtimeAmount;
      meta.allowances += p.allowances;
    } else {
      metaMap.set(p.employeeId, {
        firstName: p.firstName,
        lastName: p.lastName,
        fatherName: p.fatherName,
        birthDate: p.birthDate,
        insuranceNumber: p.insuranceNumber,
        gender: p.gender,
        jobTitle: p.jobTitle,
        workDays: p.workDays,
        baseSalary: p.baseSalary,
        overtimeAmount: p.overtimeAmount,
        allowances: p.allowances,
      });
    }
  }

  let runGrossTotal = 0n;
  let runTaxTotal = 0n;
  let runEmployeeInsuranceTotal = 0n;
  let runEmployerInsuranceTotal = 0n;
  let runUnemploymentInsuranceTotal = 0n;

  for (const run of yearRuns) {
    runGrossTotal += run.totalGross;
    runTaxTotal += run.totalIncomeTax;
    runEmployeeInsuranceTotal += run.totalEmployeeInsurance;
    runEmployerInsuranceTotal += run.totalEmployerInsurance;
    runUnemploymentInsuranceTotal += run.totalUnemploymentInsurance;
  }

  const problems: string[] = [];
  if (payslipGrossTotal !== runGrossTotal) {
    problems.push(`totalGross mismatch: payslips=${payslipGrossTotal} != runs=${runGrossTotal}`);
  }
  if (payslipTaxTotal !== runTaxTotal) {
    problems.push(`totalIncomeTax mismatch: payslips=${payslipTaxTotal} != runs=${runTaxTotal}`);
  }
  if (payslipEmployeeInsuranceTotal !== runEmployeeInsuranceTotal) {
    problems.push(
      `totalEmployeeInsurance mismatch: payslips=${payslipEmployeeInsuranceTotal} != runs=${runEmployeeInsuranceTotal}`,
    );
  }
  if (payslipEmployerInsuranceTotal !== runEmployerInsuranceTotal) {
    problems.push(
      `totalEmployerInsurance mismatch: payslips=${payslipEmployerInsuranceTotal} != runs=${runEmployerInsuranceTotal}`,
    );
  }
  if (payslipUnemploymentInsuranceTotal !== runUnemploymentInsuranceTotal) {
    problems.push(
      `totalUnemploymentInsurance mismatch: payslips=${payslipUnemploymentInsuranceTotal} != runs=${runUnemploymentInsuranceTotal}`,
    );
  }

  if (problems.length > 0) {
    blockingReasons.push('عدم تطابق جمع فیش‌های حقوقی با جمع لیست‌های ماهانه.');
  }

  const wageTaxSummary = Array.from(wageTaxMap.values()).sort(
    (a, b) => a.employeeId - b.employeeId,
  );
  const insuranceSummary = Array.from(insuranceMap.values()).sort(
    (a, b) => a.employeeId - b.employeeId,
  );

  const wageTaxExport = buildWageTaxFiles(
    year,
    12,
    'MAIN',
    wageTaxSummary.map((row) => {
      const meta = metaMap.get(row.employeeId)!;
      const ins = insuranceMap.get(row.employeeId)!;
      return {
        nationalId: row.nationalId,
        firstName: meta.firstName,
        lastName: meta.lastName,
        fatherName: meta.fatherName,
        birthDate: meta.birthDate,
        isNew: false,
        workDays: meta.workDays,
        basePay: Number(meta.baseSalary), // money-ok: integer rial export preview
        overtimePay: Number(meta.overtimeAmount), // money-ok: integer rial export preview
        allowances: Number(meta.allowances), // money-ok: integer rial export preview
        nonCash: 0,
        eidi: 0,
        grossPay: Number(row.grossPay), // money-ok: integer rial export preview
        employeeInsurance: Number(ins.employeeShare), // money-ok: integer rial export preview
        taxableIncome: Number(row.taxableBase), // money-ok: integer rial export preview
        incomeTax: Number(row.taxWithheld), // money-ok: integer rial export preview
      };
    }),
    {
      totalGross: Number(payslipGrossTotal), // money-ok: integer rial export preview
      totalTax: Number(payslipTaxTotal), // money-ok: integer rial export preview
    },
  );

  const insuranceExport = insuranceOptions
    ? buildInsuranceList(
        insuranceOptions.workshop,
        year,
        12,
        insuranceSummary.map((row) => {
          const meta = metaMap.get(row.employeeId)!;
          const wt = wageTaxMap.get(row.employeeId)!;
          const dailyWage = meta.workDays > 0 ? meta.baseSalary / BigInt(meta.workDays) : 0n;
          return {
            insuranceNumber: meta.insuranceNumber,
            firstName: meta.firstName,
            lastName: meta.lastName,
            fatherName: meta.fatherName,
            nationalId: row.nationalId,
            birthDate: meta.birthDate,
            gender: meta.gender,
            jobTitle: meta.jobTitle,
            startDate: '',
            endDate: '',
            // DSK_DD is a 2-digit monthly field (0..31); cap annual aggregate for preview DBF
            workDays: Math.min(meta.workDays, 31),
            dailyWage: Number(dailyWage), // money-ok: integer rial DBF export preview
            insurableWage: Number(row.insurableWage), // money-ok: integer rial DBF export preview
            grossPay: Number(wt.grossPay), // money-ok: integer rial DBF export preview
            employeeInsurance: Number(row.employeeShare), // money-ok: integer rial DBF export preview
            employerInsurance: Number(row.employerShare), // money-ok: integer rial DBF export preview
            unemploymentInsurance: Number(row.unemploymentShare), // money-ok: integer rial DBF export preview
          };
        }),
        insuranceOptions.employerRatePercent,
      )
    : null;

  const unverifiedFields = Array.from(
    new Set([
      ...ANNUAL_CLOSE_UNVERIFIED_FIELDS,
      ...wageTaxExport.unverified,
    ]),
  );

  return {
    year,
    canClose: blockingReasons.length === 0,
    blockingReasons,
    wageTaxSummary,
    insuranceSummary,
    reconciliation: {
      ok: problems.length === 0,
      problems,
      payslipGrossTotal,
      runGrossTotal,
      payslipTaxTotal,
      runTaxTotal,
      payslipEmployeeInsuranceTotal,
      runEmployeeInsuranceTotal,
      payslipEmployerInsuranceTotal,
      runEmployerInsuranceTotal,
      payslipUnemploymentInsuranceTotal,
      runUnemploymentInsuranceTotal,
    },
    wageTaxExport,
    insuranceExport,
    unverifiedFields,
    uploadReady: false,
  };
}
