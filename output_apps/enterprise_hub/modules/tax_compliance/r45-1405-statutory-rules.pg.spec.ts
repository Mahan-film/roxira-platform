/**
 * R45 1405 default-pack statutory rules on REAL PostgreSQL as roxira_app (NOSUPERUSER NOBYPASSRLS).
 * Verifies migration 1789900099100 defaults, HR Art. 84/91 exemptions, BusinessTax Art. 101 caps,
 * DoctorWithholding Art. 163 vs Art. 199, and FORCE RLS tenant isolation.
 */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { AuditService } from '../access/services/audit.service';
import { AccountingService } from '../accounting/services/accounting.service';
import { EmployeeEntity } from '../hr/entities/employee.entity';
import { EmploymentContractEntity } from '../hr/entities/employment-contract.entity';
import { AllowanceTaxTreatment, Gender, MaritalStatus } from '../hr/enums/hr.enum';
import { HrRepository } from '../hr/repositories/hr.repository';
import { HrService } from '../hr/services/hr.service';
import { PayrollRunService } from '../hr/services/payroll-run.service';
import { StatutoryRepository } from '../hr/statutory/statutory.repository';
import { StatutoryService } from '../hr/statutory/statutory.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { BusinessTaxService } from './services/business-tax.service';
import { DoctorWithholdingService } from './services/doctor-withholding.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';

const M = 1_000_000;

describePg('R45 1405 default-pack statutory rules (PostgreSQL roxira_app + FORCE RLS)', () => {
  let testDb: TestDatabaseContext;
  let statutoryRepo: StatutoryRepository;
  let statutoryService: StatutoryService;
  let hrRepo: HrRepository;
  let payrollRuns: PayrollRunService;
  let businessTax: BusinessTaxService;
  let doctorWithholding: DoctorWithholdingService;

  beforeAll(async () => {
    testDb = await createTestDatabase('r45_statutory');

    statutoryRepo = new StatutoryRepository(testDb.scope);
    statutoryService = new StatutoryService(
      statutoryRepo,
      { record: async () => undefined } as unknown as AuditService,
    );
    hrRepo = new HrRepository(testDb.scope, testDb.app);

    const accounting = {
      listAccounts: async () => [],
      createAccount: async () => undefined,
      findJournalEntryByNumber: async () => null,
      createJournalEntry: async () => ({ id: '00000000-0000-0000-0000-000000000000', entryNumber: 'J-1' }),
    } as unknown as AccountingService;
    const postingRules = new PostingRulesService(
      new PostingRulesRepository(testDb.scope),
      accounting,
    );
    const hr = new HrService(hrRepo, accounting, statutoryService, postingRules);
    payrollRuns = new PayrollRunService(
      hrRepo,
      hr,
      accounting,
      statutoryService,
      postingRules,
    );
    businessTax = new BusinessTaxService(statutoryRepo);
    doctorWithholding = new DoctorWithholdingService(statutoryRepo);
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('runs as roxira_app NOSUPERUSER NOBYPASSRLS and loads 1405 default-pack statutory parameters', async () => {
    const [roleRow] = await testDb.app.query(
      `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRow.current_user).toBe('roxira_app');
    expect(roleRow.rolsuper).toBe(false);
    expect(roleRow.rolbypassrls).toBe(false);

    const rates = await statutoryService.ratesFor(T1, 1405);
    expect(rates.annualTaxBrackets).toEqual([
      { upTo: 4_800_000_000, rate: '0' },
      { upTo: 9_600_000_000, rate: '0.1' },
      { upTo: 12_000_000_000, rate: '0.15' },
      { upTo: 14_400_000_000, rate: '0.2' },
      { upTo: 16_800_000_000, rate: '0.25' },
      { upTo: null, rate: '0.3' },
    ]);
    expect(rates.eidiExemptCeiling).toBe(400_000_000);
    expect(rates.nonCashExemptAnnual).toBe(800_000_000);
    expect(rates.housingAllowance).toBe(30_000_000);
    expect(rates.foodAllowance).toBe(22_000_000);
    expect(rates.childAllowancePerChild).toBe(16_625_550);
    expect(rates.marriageAllowance).toBe(5_000_000);

    const rows = await statutoryRepo.findForYear(T1, 'IR', 1405);
    const byKey = new Map(rows.map((r) => [r.paramKey, r]));
    expect(byKey.get('income_exemption_ceiling_art57_art101')?.value).toBe(2_800_000_000);
    expect(byKey.get('civil_partnership_max_exemptions')?.value).toBe(2);
    expect(byKey.get('doctor_fee_withholding_rate')?.value).toBe('0.1');
    expect(byKey.get('withholding_late_penalty_rate')?.value).toBe('0.1');
    expect(byKey.get('withholding_late_penalty_monthly_rate')?.value).toBe('0.025');
  });

  it('computes payroll runs under FORCE RLS with 4 statutory exempt allowances excluded and welfare taxed', async () => {
    const now = new Date();
    const emp = await testDb.owner.getRepository(EmployeeEntity).save({
      tenantId: T1,
      employeeNumber: 'R45-1',
      firstName: 'سارا',
      lastName: 'محمدی',
      nationalId: '0099887766',
      gender: Gender.FEMALE,
      mobile: '09121112233',
      jobTitle: 'کارشناس ارشد',
      department: 'فنی',
      maritalStatus: MaritalStatus.MARRIED,
      dependants: 1,
      hireDate: '2026-03-21',
      insuranceNumber: '98765432',
      createdAt: now,
    });
    const contract = await testDb.owner.getRepository(EmploymentContractEntity).save({
      tenantId: T1,
      contractNumber: 'R45-C1',
      employeeId: emp.id,
      startDate: '2026-03-21',
      jobTitle: 'کارشناس ارشد',
      department: 'فنی',
      baseSalary: 500 * M,
      housingAllowance: 30 * M,
      foodAllowance: 22 * M,
      childAllowance: 0,
      insuranceRate: 0.07,
      createdAt: now,
      updatedAt: now,
    } as Partial<EmploymentContractEntity>);
    await hrRepo.replaceAllowances(T1, contract.id, [
      {
        title: 'رفاهی اختیاری',
        amount: 50 * M,
        insurable: false,
        taxTreatment: AllowanceTaxTreatment.PROGRESSIVE,
      },
    ]);

    const run = await payrollRuns.createOrRecalculate(T1, {
      periodYear: 1405,
      periodMonth: 1,
    });
    expect(run.payslips).toHaveLength(1);
    const slip = run.payslips[0];
    expect(slip.housingAllowance).toBe(30 * M);
    expect(slip.foodAllowance).toBe(22 * M);
    expect(slip.childAllowance).toBe(16_625_550);
    expect(slip.marriageAllowance).toBe(5 * M);
    // Gross includes 31d of 500M base (~516,666,667) + 30M + 22M + 16,625,550 + 5M + 50M welfare
    // Statutory exempt sum (73,625,550) + employeeInsurance are deducted from taxableIncome; 50M welfare remains taxable
    expect(slip.taxableIncome).toBe(
      slip.grossPay - slip.insuranceDeduction - 73_625_550,
    );

    // Cross-tenant isolation via FORCE RLS
    const t2Runs = await payrollRuns.listRuns(T2);
    expect(t2Runs).toHaveLength(0);
  });

  it('enforces Art. 101 2.8B single / 5.6B 2-partner civil partnership caps with FORCE RLS tenant isolation', async () => {
    await statutoryService.setValue(T1, 'admin-1', {
      fiscalYear: 1405,
      key: 'income_tax_art131_brackets',
      value: [
        { upTo: 500_000_000, rate: '0.15' },
        { upTo: 1_000_000_000, rate: '0.2' },
        { upTo: null, rate: '0.25' },
      ],
      source: 'بسته پیش‌فرض ماده ۱۳۱ تست PG',
      verified: false,
    });

    const sole = await businessTax.preview(T1, {
      fiscalYear: 1405,
      mode: 'SOLE',
      units: [{ revenue: '3300000000', deductibleExpenses: '0' }],
    });
    expect(sole.exemptionsUsed).toBe(1);
    expect(sole.taxpayers[0]).toMatchObject({
      exemption: '2800000000.00',
      taxableIncome: '500000000.00',
      tax: '75000000.00',
    });

    const partnership = await businessTax.preview(T1, {
      fiscalYear: 1405,
      mode: 'PARTNERSHIP',
      units: [{ revenue: '9000000000', deductibleExpenses: '0' }],
      partners: [
        { name: 'زوجه', shareBps: 2500, spouseGroup: 'C1' },
        { name: 'زوج', shareBps: 2500, spouseGroup: 'C1', isHusband: true },
        { name: 'شریک آزاد', shareBps: 5000 },
      ],
    });
    expect(partnership.exemptionsUsed).toBe(2);
    expect(partnership.taxpayers.map((t) => t.exemption)).toEqual([
      '0.00',
      '2250000000.00',
      '2800000000.00',
    ]);

    // T2 cannot read T1's income_tax_art131_brackets under FORCE RLS
    await expect(
      businessTax.preview(T2, {
        fiscalYear: 1405,
        mode: 'SOLE',
        units: [{ revenue: '3300000000', deductibleExpenses: '0' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('computes Art. 163 10% medical contract withholding without Art. 199 penalty from migrated 1405 rows', async () => {
    const art163 = await doctorWithholding.preview(T1, {
      fiscalYear: 1405,
      regime: 'MEDICAL_CONTRACT_ART163',
      remittedOn: '2026-09-30',
      payments: [
        { paidOn: '2026-06-01', amount: '500000000', doctorRef: 'dr-163', kind: 'FEE' },
      ],
    });
    expect(art163.regime).toBe('MEDICAL_CONTRACT_ART163');
    expect(art163.totalWithheld).toBe('50000000.00');
    expect(art163.latePenalty).toBeNull();
    expect(art163.lines[0].latePenalty).toBeNull();

    const medicalCenter = await doctorWithholding.preview(T2, {
      fiscalYear: 1405,
      regime: 'MEDICAL_CENTER',
      remittedOn: '2026-08-30',
      payments: [
        { paidOn: '2026-06-01', amount: '500000000', doctorRef: 'dr-center', kind: 'FEE' },
      ],
    });
    expect(medicalCenter.regime).toBe('MEDICAL_CENTER');
    expect(medicalCenter.totalWithheld).toBe('50000000.00');
    expect(medicalCenter.latePenalty).toEqual({
      remittedOn: '2026-08-30',
      monthsLate: 2,
      amount: '7500000.00',
    });
  });
});
