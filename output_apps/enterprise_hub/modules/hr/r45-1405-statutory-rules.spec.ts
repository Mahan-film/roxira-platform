import 'reflect-metadata';
import { AllowanceTaxTreatment, WageTaxRegime } from './enums/hr.enum';
import {
  calculatePayroll,
  evaluateWageTaxBracketsBigInt,
  PayrollYearToDate,
} from './services/payroll-calculator';
import { seededRates } from './statutory/__fixtures__/seeded-rates';
import { BusinessTaxService } from '../tax_compliance/services/business-tax.service';
import { DoctorWithholdingService } from '../tax_compliance/services/doctor-withholding.service';
import { StatutoryRepository } from './statutory/statutory.repository';

const rates1405 = seededRates(1405);
const MINOR = 100n; // 1 IRR = 100 minor units for BigInt bracket checks

const makeRow = (key: string, value: unknown) => ({
  paramKey: key,
  value,
  effectiveFrom: '2026-03-21',
  version: 1,
  source: 'default-pack-1405',
  verified: false,
  tenantId: null,
});

describe('R45 1405 default-pack statutory rules (BigInt minor units)', () => {
  it('evaluates Art. 84 4,800,000,000 annual / 400,000,000 monthly exemption and 10/15/20/25/30% brackets in BigInt minor units', () => {
    // 400M IRR/mo = 40,000,000,000 minor units at 0%
    expect(
      evaluateWageTaxBracketsBigInt(
        400_000_000n * MINOR,
        1,
        rates1405.annualTaxBrackets,
        MINOR,
      ),
    ).toBe(0n);

    // Annual thresholds: 4.8B (0%), 9.6B (10%), 12.0B (15%), 14.4B (20%), 16.8B (25%), >16.8B (30%)
    expect(
      evaluateWageTaxBracketsBigInt(
        4_800_000_000n * MINOR,
        12,
        rates1405.annualTaxBrackets,
        MINOR,
      ),
    ).toBe(0n);

    // 18,000,000,000 IRR annual:
    // 4.8B@0 + 4.8B@10% (480M) + 2.4B@15% (360M) + 2.4B@20% (480M) + 2.4B@25% (600M) + 1.2B@30% (360M)
    // Total = 2,280,000,000 IRR = 228,000,000,000 minor units
    expect(
      evaluateWageTaxBracketsBigInt(
        18_000_000_000n * MINOR,
        12,
        rates1405.annualTaxBrackets,
        MINOR,
      ),
    ).toBe(2_280_000_000n * MINOR);

    // Non-trivial BigInt minor-unit precision (30% slice + 0.50 minor unit rounding):
    // 16.8B + 1.05 IRR -> 1,920,000,000 IRR + 0.315 IRR -> rounds half-up to 32 minor units
    expect(
      evaluateWageTaxBracketsBigInt(
        16_800_000_000n * MINOR + 105n,
        12,
        rates1405.annualTaxBrackets,
        MINOR,
      ),
    ).toBe(1_920_000_000n * MINOR + 32n);
  });

  it('enforces Art. 91 Cl. 10 (1/12 eidi = 400M) and Art. 91 Cl. 13 (2/12 non-cash = 800M) ceilings', () => {
    expect(rates1405.eidiExemptCeiling).toBe(400_000_000);
    expect(rates1405.nonCashExemptAnnual).toBe(800_000_000);

    const noYtd: PayrollYearToDate = {
      months: 11,
      taxableIncome: 4_400_000_000,
      progressiveTax: 0,
      nonCash: 0,
      eidi: 0,
    };

    // Base 400M/mo -> YTD 4.4B leaves 400M monthly exemption.
    // Eidi 650M: 400M exempt, 250M taxable at 10% = 25M tax.
    const withEidi = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 400_000_000,
      housingAllowance: 0,
      foodAllowance: 0,
      children: 0,
      seniorityYears: 0,
      insuranceSubject: false,
      eidi: 650_000_000,
      yearToDate: noYtd,
    });
    expect(withEidi.taxableIncome).toBe(650_000_000);
    expect(withEidi.incomeTax).toBe(25_000_000);

    // Non-cash 950M in month 1: 800M exempt, 150M joins taxableIncome.
    const withNonCash = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 400_000_000,
      housingAllowance: 0,
      foodAllowance: 0,
      children: 0,
      seniorityYears: 0,
      insuranceSubject: false,
      allowances: [
        {
          title: 'کارت هدیه و بن رفاهی',
          amount: 950_000_000,
          insurable: false,
          taxTreatment: AllowanceTaxTreatment.NON_CASH,
        },
      ],
    });
    expect(withNonCash.taxableIncome).toBe(550_000_000);
    expect(withNonCash.incomeTax).toBe(15_000_000);
  });

  it('separates the 4 statutory exempt allowances from taxable discretionary welfare', () => {
    // At exact statutory ceilings: housing 30M, food 22M, 1 child 16,625,550, marriage 5M
    const exactStatutory = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 500_000_000,
      housingAllowance: 30_000_000,
      foodAllowance: 22_000_000,
      children: 1,
      married: true,
      seniorityYears: 0,
      insuranceSubject: false,
    });
    expect(exactStatutory.statutoryExemptAllowances).toEqual({
      housingExempt: 30_000_000,
      foodExempt: 22_000_000,
      childExempt: 16_625_550,
      familyExempt: 5_000_000,
      totalExempt: 73_625_550,
      excessTaxableWelfare: 0,
      discretionaryWelfareLines: 0,
      taxableDiscretionaryWelfare: 0,
    });
    // Taxable = base 500M only (all 4 statutory allowances excluded from tax base)
    expect(exactStatutory.taxableIncome).toBe(500_000_000);
    expect(exactStatutory.incomeTax).toBe(10_000_000);

    // Excess housing (+20M), excess food (+8M), and discretionary welfare line (+50M) remain taxable:
    const withWelfare = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 500_000_000,
      housingAllowance: 50_000_000,
      foodAllowance: 30_000_000,
      children: 1,
      married: true,
      seniorityYears: 0,
      insuranceSubject: false,
      allowances: [
        {
          title: 'کمک‌هزینه رفاهی اختیاری',
          amount: 50_000_000,
          insurable: false,
          taxTreatment: AllowanceTaxTreatment.PROGRESSIVE,
        },
      ],
    });
    expect(withWelfare.statutoryExemptAllowances).toEqual({
      housingExempt: 30_000_000,
      foodExempt: 22_000_000,
      childExempt: 16_625_550,
      familyExempt: 5_000_000,
      totalExempt: 73_625_550,
      excessTaxableWelfare: 28_000_000,
      discretionaryWelfareLines: 50_000_000,
      taxableDiscretionaryWelfare: 78_000_000,
    });
    expect(withWelfare.taxableIncome).toBe(578_000_000);
    expect(withWelfare.incomeTax).toBe(17_800_000);
    expect(withWelfare.netPay).toBe(withWelfare.grossPay - withWelfare.incomeTax);
  });

  it('prorates housing and food exemptions on unpaid absence days while keeping child and marriage fixed', () => {
    const partialMonth = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 450_000_000,
      housingAllowance: 30_000_000,
      foodAllowance: 22_000_000,
      children: 1,
      married: true,
      seniorityYears: 0,
      insuranceSubject: false,
      absenceDays: 15,
    });
    expect(partialMonth.statutoryExemptAllowances.housingExempt).toBe(15_000_000);
    expect(partialMonth.statutoryExemptAllowances.foodExempt).toBe(11_000_000);
    expect(partialMonth.statutoryExemptAllowances.childExempt).toBe(16_625_550);
    expect(partialMonth.statutoryExemptAllowances.familyExempt).toBe(5_000_000);
    expect(partialMonth.statutoryExemptAllowances.totalExempt).toBe(47_625_550);
    expect(partialMonth.taxableIncome).toBe(225_000_000);
  });

  it('enforces Art. 101 2.8B single / 5.6B 2-partner civil partnership cap where spouses count as one partner', async () => {
    const art131Brackets = [
      { upTo: 500_000_000, rate: '0.15' },
      { upTo: 1_000_000_000, rate: '0.2' },
      { upTo: null, rate: '0.25' },
    ];
    const repo = {
      findForYear: jest.fn().mockResolvedValue([
        makeRow('income_tax_art131_brackets', art131Brackets),
        makeRow('income_exemption_ceiling_art57_art101', 2_800_000_000),
        makeRow('civil_partnership_max_exemptions', 2),
      ]),
    } as unknown as StatutoryRepository;
    const service = new BusinessTaxService(repo);

    // Sole business owner: 2,800,000,000 single exemption
    const sole = await service.preview('tenant-a', {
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

    // Two unrelated partners: 2 x 2.8B = 5.6B exemption pool
    const twoPartners = await service.preview('tenant-a', {
      fiscalYear: 1405,
      mode: 'PARTNERSHIP',
      units: [{ revenue: '6000000000', deductibleExpenses: '0' }],
      partners: [
        { name: 'شریک ۱', shareBps: 5000 },
        { name: 'شریک ۲', shareBps: 5000 },
      ],
    });
    expect(twoPartners.exemptionsUsed).toBe(2);
    expect(twoPartners.taxpayers.map((t) => t.exemption)).toEqual([
      '2800000000.00',
      '2800000000.00',
    ]);

    // Spouse pair only: counts as 1 effective partner -> 2.8B total exemption (husband only)
    const spouseOnly = await service.preview('tenant-a', {
      fiscalYear: 1405,
      mode: 'PARTNERSHIP',
      units: [{ revenue: '6000000000', deductibleExpenses: '0' }],
      partners: [
        { name: 'همسر', shareBps: 5000, spouseGroup: 'G1' },
        { name: 'شوهر', shareBps: 5000, spouseGroup: 'G1', isHusband: true },
      ],
    });
    expect(spouseOnly.exemptionsUsed).toBe(1);
    expect(spouseOnly.taxpayers[0]).toMatchObject({ exemption: '0.00', taxableIncome: '3000000000.00' });
    expect(spouseOnly.taxpayers[1]).toMatchObject({ exemption: '2800000000.00', taxableIncome: '200000000.00' });

    // Spouse pair + 1 unrelated partner -> 2 effective partners -> 5.6B cap; 4 partners capped at 2 exemptions (5.6B)
    const threePartnersWithSpouses = await service.preview('tenant-a', {
      fiscalYear: 1405,
      mode: 'PARTNERSHIP',
      units: [{ revenue: '9000000000', deductibleExpenses: '0' }],
      partners: [
        { name: 'زوجه', shareBps: 2500, spouseGroup: 'G1' },
        { name: 'زوج', shareBps: 2500, spouseGroup: 'G1', isHusband: true },
        { name: 'شریک سوم', shareBps: 5000 },
      ],
    });
    expect(threePartnersWithSpouses.exemptionsUsed).toBe(2);
    expect(threePartnersWithSpouses.taxpayers.map((t) => t.exemption)).toEqual([
      '0.00',
      '2250000000.00',
      '2800000000.00',
    ]);

    const fourUnrelated = await service.preview('tenant-a', {
      fiscalYear: 1405,
      mode: 'PARTNERSHIP',
      units: [{ revenue: '12000000000', deductibleExpenses: '0' }],
      partners: [
        { shareBps: 2500 },
        { shareBps: 2500 },
        { shareBps: 2500 },
        { shareBps: 2500 },
      ],
    });
    expect(fourUnrelated.exemptionsUsed).toBe(2);
    expect(fourUnrelated.taxpayers.map((t) => t.exemption)).toEqual([
      '1400000000.00',
      '1400000000.00',
      '1400000000.00',
      '1400000000.00',
    ]);
  });

  it('computes Art. 163 10% medical contract withholding without Art. 199 late penalties', async () => {
    const repo = {
      findForYear: jest.fn().mockResolvedValue([makeRow('doctor_fee_withholding_rate', '0.1')]),
    } as unknown as StatutoryRepository;
    const service = new DoctorWithholdingService(repo);
    const preview = await service.preview('tenant-a', {
      fiscalYear: 1405,
      regime: 'MEDICAL_CONTRACT_ART163',
      remittedOn: '2026-10-20',
      payments: [
        { paidOn: '2026-06-01', amount: '500000000', doctorRef: 'dr-art163', kind: 'FEE' },
      ],
    });
    expect(preview.regime).toBe('MEDICAL_CONTRACT_ART163');
    expect(preview.totalWithheld).toBe('50000000.00');
    expect(preview.lines[0].latePenalty).toBeNull();
    expect(preview.latePenalty).toBeNull();
  });

  it('keeps FLAT wage tax regime operational above the 400M monthly exemption', () => {
    const flatResult = calculatePayroll({
      rates: rates1405,
      monthlyBaseWage: 600_000_000,
      housingAllowance: 30_000_000,
      foodAllowance: 22_000_000,
      children: 0,
      seniorityYears: 0,
      insuranceSubject: false,
      taxRegime: WageTaxRegime.FLAT,
    });
    expect(flatResult.taxableIncome).toBe(600_000_000);
    expect(flatResult.incomeTax).toBe(20_000_000);
  });
});
