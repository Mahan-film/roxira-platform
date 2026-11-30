import { PayrollRunStatus } from './enums/hr.enum';
import {
  AnnualClosePayslipInput,
  AnnualCloseRunInput,
  assertPayrollYearOpen,
  buildAnnualPayrollCloseSummary,
} from './services/annual-close';
import { readDbf } from './services/dbf-file';

function makeFixtureYear(year = 1405): {
  runs: AnnualCloseRunInput[];
  payslips: AnnualClosePayslipInput[];
} {
  const runs: AnnualCloseRunInput[] = [];
  const payslips: AnnualClosePayslipInput[] = [];
  let slipId = 1;

  for (let month = 1; month <= 12; month += 1) {
    const p1: AnnualClosePayslipInput = {
      id: slipId++,
      payrollRunId: month,
      periodYear: year,
      periodMonth: month,
      employeeId: 101,
      nationalId: '0012345678',
      firstName: 'Ali',
      lastName: 'Rezaei',
      fatherName: 'Hassan',
      birthDate: '13700101',
      insuranceNumber: '12345678',
      gender: 'MALE',
      jobTitle: 'Accountant',
      workDays: 30,
      baseSalary: 120_000_000n,
      overtimeAmount: 10_000_000n,
      allowances: 20_000_000n,
      exemptAmount: 10_000_000n,
      grossPay: 150_000_000n,
      insurableWage: 140_000_000n,
      taxableIncome: 140_000_000n,
      incomeTax: 5_000_000n,
      employeeInsurance: 9_800_000n,
      employerInsurance: 28_000_000n,
      unemploymentInsurance: 4_200_000n,
      netPay: 135_200_000n,
    };

    const p2: AnnualClosePayslipInput = {
      id: slipId++,
      payrollRunId: month,
      periodYear: year,
      periodMonth: month,
      employeeId: 102,
      nationalId: '0087654321',
      firstName: 'Sara',
      lastName: 'Mohammadi',
      fatherName: 'Hossein',
      birthDate: '13720515',
      insuranceNumber: '87654321',
      gender: 'FEMALE',
      jobTitle: 'Analyst',
      workDays: 30,
      baseSalary: 160_000_000n,
      overtimeAmount: 0n,
      allowances: 40_000_000n,
      exemptAmount: 15_000_000n,
      grossPay: 200_000_000n,
      insurableWage: 185_000_000n,
      taxableIncome: 185_000_000n,
      incomeTax: 12_000_000n,
      employeeInsurance: 12_950_000n,
      employerInsurance: 37_000_000n,
      unemploymentInsurance: 5_550_000n,
      netPay: 175_050_000n,
    };

    payslips.push(p1, p2);
    runs.push({
      id: month,
      periodYear: year,
      periodMonth: month,
      status: PayrollRunStatus.POSTED,
      totalGross: p1.grossPay + p2.grossPay,
      totalInsurable: p1.insurableWage + p2.insurableWage,
      totalEmployeeInsurance: p1.employeeInsurance + p2.employeeInsurance,
      totalEmployerInsurance: p1.employerInsurance + p2.employerInsurance,
      totalUnemploymentInsurance: p1.unemploymentInsurance + p2.unemploymentInsurance,
      totalIncomeTax: p1.incomeTax + p2.incomeTax,
      totalNet: p1.netPay + p2.netPay,
    });
  }

  return { runs, payslips };
}

describe('Annual payroll close (HR-CLOSE-01, #373)', () => {
  it('sums 12 monthly runs for 2 employees in exact integer rials and reconciles', () => {
    const { runs, payslips } = makeFixtureYear(1405);
    const summary = buildAnnualPayrollCloseSummary(1405, runs, payslips, {
      workshop: {
        workshopCode: '0123456789',
        workshopName: 'Test Workshop',
        employerName: 'Test Employer',
      },
      employerRatePercent: 23,
    });

    expect(summary.canClose).toBe(true);
    expect(summary.blockingReasons).toEqual([]);
    expect(summary.reconciliation.ok).toBe(true);
    expect(summary.reconciliation.problems).toEqual([]);

    expect(summary.wageTaxSummary).toHaveLength(2);
    expect(summary.wageTaxSummary[0]).toMatchObject({
      employeeId: 101,
      monthsWorked: 12,
      grossPay: 1_800_000_000n,
      exemptAmount: 120_000_000n,
      taxableBase: 1_680_000_000n,
      taxWithheld: 60_000_000n,
    });
    expect(summary.wageTaxSummary[1]).toMatchObject({
      employeeId: 102,
      monthsWorked: 12,
      grossPay: 2_400_000_000n,
      exemptAmount: 180_000_000n,
      taxableBase: 2_220_000_000n,
      taxWithheld: 144_000_000n,
    });

    expect(summary.insuranceSummary[0]).toMatchObject({
      employeeId: 101,
      insurableWage: 1_680_000_000n,
      employeeShare: 117_600_000n,
      employerShare: 336_000_000n,
      unemploymentShare: 50_400_000n,
    });

    // WP/DSK exports round-trip through readDbf and stay uploadReady: false
    expect(summary.uploadReady).toBe(false);
    expect(summary.unverifiedFields.length).toBeGreaterThan(0);
    expect(summary.insuranceExport).not.toBeNull();
    const dskWor = readDbf(Buffer.from(summary.insuranceExport!.workersDbf, 'base64'));
    expect(dskWor).toHaveLength(2);
    expect(summary.wageTaxExport.uploadReady).toBe(false);
  });

  it('refuses close when a month is missing or still DRAFT, and blocks edits after close', () => {
    const { runs, payslips } = makeFixtureYear(1405);
    runs[11] = { ...runs[11], status: PayrollRunStatus.DRAFT };
    const missingMonthRuns = runs.slice(0, 11);

    const draftSummary = buildAnnualPayrollCloseSummary(1405, runs, payslips);
    expect(draftSummary.canClose).toBe(false);
    expect(draftSummary.blockingReasons.some((r) => r.includes('12'))).toBe(true);

    const missingSummary = buildAnnualPayrollCloseSummary(1405, missingMonthRuns, payslips);
    expect(missingSummary.canClose).toBe(false);
    expect(missingSummary.blockingReasons.some((r) => r.includes('12'))).toBe(true);

    expect(() => assertPayrollYearOpen(1405, new Set([1405]))).toThrow(/1405/);
    expect(() => assertPayrollYearOpen(1406, new Set([1405]))).not.toThrow();
  });

  it('reports payslip vs run total mismatches instead of silently fixing them', () => {
    const { runs, payslips } = makeFixtureYear(1405);
    runs[0] = { ...runs[0], totalIncomeTax: runs[0].totalIncomeTax + 1n };

    const summary = buildAnnualPayrollCloseSummary(1405, runs, payslips);
    expect(summary.reconciliation.ok).toBe(false);
    expect(summary.reconciliation.problems.some((p) => p.includes('totalIncomeTax'))).toBe(true);
    expect(summary.canClose).toBe(false);
  });
});
