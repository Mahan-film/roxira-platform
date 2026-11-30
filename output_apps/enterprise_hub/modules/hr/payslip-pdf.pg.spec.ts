/**
 * #1473 S9: payslip PDF generation on PostgreSQL as role roxira_app (NOSUPERUSER NOBYPASSRLS,
 * FORCE RLS) with real PDF text extraction asserting that employee identity, gross, net,
 * income tax, and insurance figures in the generated PDF match the posted payroll voucher.
 *
 * Skipped unless ROXIRA_TEST_PG_HOST is set; each run creates and drops its own database.
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55441 npx jest modules/hr/payslip-pdf.pg.spec.ts
 */
import 'reflect-metadata';
import * as zlib from 'zlib';
import { NotFoundException } from '@nestjs/common';
import { AuditService } from '../access/services/audit.service';
import { fromDb, toMinor } from '../accounting/money';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { ChartTemplateService } from '../accounting/services/chart-template.service';
import { CurrencyService } from '../currency/services/currency.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { PAYROLL_RUN_ACCOUNTS } from './constants/hr.constants';
import { EmployeeEntity } from './entities/employee.entity';
import { EmploymentContractEntity } from './entities/employment-contract.entity';
import { Gender, MaritalStatus, PayrollRunStatus } from './enums/hr.enum';
import { HrRepository } from './repositories/hr.repository';
import { HrService } from './services/hr.service';
import { PayrollRunService } from './services/payroll-run.service';
import { formatRial } from './services/payslip-pdf';
import { StatutoryRepository } from './statutory/statutory.repository';
import { StatutoryService } from './statutory/statutory.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';

const M = 1_000_000;

/**
 * Extracts Unicode text from a pdfkit-generated PDF buffer by inflating all FlateDecode streams,
 * parsing ToUnicode CMap tables (beginbfchar / beginbfrange), and decoding hex text operators.
 */
function extractPdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const streams: string[] = [];
  let cursor = 0;
  while (true) {
    const startMarker = raw.indexOf('stream', cursor);
    if (startMarker === -1) break;
    let dataStart = startMarker + 6;
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
    else if (raw[dataStart] === '\n') dataStart += 1;
    const endMarker = raw.indexOf('endstream', dataStart);
    if (endMarker === -1) break;
    const slice = pdf.subarray(dataStart, endMarker);
    try {
      streams.push(zlib.inflateSync(slice).toString('latin1'));
    } catch {
      streams.push(slice.toString('latin1'));
    }
    cursor = endMarker + 9;
  }

  const cmap = new Map<string, string>();
  const decodeUtf16Hex = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  };

  for (const s of streams) {
    for (const match of s.matchAll(/<([0-9A-Fa-f]{2,4})>\s*<([0-9A-Fa-f]+)>/g)) {
      const code = match[1].toUpperCase();
      const unicode = decodeUtf16Hex(match[2]);
      if (unicode) cmap.set(code, unicode);
    }
  }

  const pieces: string[] = [];
  for (const s of streams) {
    if (s.includes('begincmap')) continue;
    for (const m of s.matchAll(/<([0-9A-Fa-f]+)>/g)) {
      const hex = m[1].toUpperCase();
      if (hex.length % 4 === 0 && hex.length >= 4) {
        let decoded = '';
        let hits = 0;
        for (let i = 0; i < hex.length; i += 4) {
          const ch = cmap.get(hex.slice(i, i + 4));
          if (ch !== undefined) {
            decoded += ch;
            hits += 1;
          }
        }
        if (hits > 0) pieces.push(decoded);
      }
    }
  }
  return pieces.join(' ');
}

const hasAmountInPdfText = (text: string, rials: number): boolean => {
  const formatted = formatRial(rials);
  const reversed = [...formatted].reverse().join('');
  return text.includes(formatted) || text.includes(reversed);
};

describePg('payslip PDF on PostgreSQL as roxira_app (#1473 S9)', () => {
  let testDb: TestDatabaseContext;
  let runs: PayrollRunService;

  beforeAll(async () => {
    testDb = await createTestDatabase('payslip_pdf_s9');
    const repository = new HrRepository(testDb.scope, testDb.app);
    const currency = {
      convert: (v: number) => v,
      round: (v: number) => v,
    } as unknown as CurrencyService; // money-ok: identity stub, display-only base totals
    const accountingRepository = new AccountingRepository(testDb.scope);
    const accounting = new AccountingService(accountingRepository, currency);
    const statutory = new StatutoryService(
      new StatutoryRepository(testDb.scope),
      { record: async () => undefined } as unknown as AuditService,
    );
    const postingRules = new PostingRulesService(
      new PostingRulesRepository(testDb.scope),
      accounting,
    );
    const hr = new HrService(repository, accounting, statutory, postingRules);
    runs = new PayrollRunService(repository, hr, accounting, statutory, postingRules);

    const templates = new ChartTemplateService(accountingRepository);
    await templates.apply(T1, 'iran-trading');
    await templates.apply(T2, 'iran-trading');

    const now = new Date();
    const employee = await testDb.owner.getRepository(EmployeeEntity).save({
      tenantId: T1,
      employeeNumber: 'EMP-901',
      firstName: 'مریم',
      lastName: 'کریمی',
      nationalId: '0012345679',
      gender: Gender.FEMALE,
      mobile: '09120000000',
      jobTitle: 'کارمند',
      department: 'مالی',
      maritalStatus: MaritalStatus.SINGLE,
      hireDate: '2026-03-21',
      insuranceNumber: '12345678',
      createdAt: now,
    });
    await testDb.owner.getRepository(EmploymentContractEntity).save({
      tenantId: T1,
      contractNumber: 'C-EMP-901',
      employeeId: employee.id,
      startDate: '2026-03-21',
      jobTitle: 'کارمند',
      department: 'مالی',
      baseSalary: 900 * M,
      housingAllowance: 30 * M,
      foodAllowance: 22 * M,
      childAllowance: 0,
      insuranceRate: 0.07,
      createdAt: now,
      updatedAt: now,
    } as Partial<EmploymentContractEntity>);
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('generates a valid payslip PDF whose extracted text matches the posted payroll voucher and enforces tenant isolation', async () => {
    const draft = await runs.createOrRecalculate(T1, {
      periodYear: 1405,
      periodMonth: 1,
    });
    expect(draft.status).toBe(PayrollRunStatus.DRAFT);
    expect(draft.payslips).toHaveLength(1);

    const posted = await runs.postRun(T1, draft.id);
    expect(posted.status).toBe(PayrollRunStatus.POSTED);
    expect(posted.journalEntryId).toBeGreaterThan(0);

    const slip = draft.payslips[0];
    const pdf = await runs.payslipsPdf(T1, posted.id, slip.id);
    expect(pdf.filename).toContain('.pdf');
    expect(pdf.body.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const extracted = extractPdfText(pdf.body);
    expect(extracted.length).toBeGreaterThan(40);
    // Employee identity and payslip number appear in the extracted PDF text.
    expect(extracted).toContain('EMP-901');
    expect(extracted).toContain(slip.payslipNumber);

    // Extracted PDF figures match the posted payroll voucher lines on the real ledger.
    const voucherLines: Array<{ code: string; debit: string; credit: string }> =
      await testDb.rawQuery(
        `SELECT a.code, l.debit, l.credit FROM fin_journal_entry_lines l
           JOIN fin_chart_of_accounts a ON a.id = l.account_id
          WHERE l.journal_entry_id = $1`,
        [posted.journalEntryId],
      );
    const debitOf = (code: string): bigint =>
      voucherLines
        .filter((l) => l.code === code)
        .reduce((s, l) => s + fromDb(l.debit), 0n);
    const creditOf = (code: string): bigint =>
      voucherLines
        .filter((l) => l.code === code)
        .reduce((s, l) => s + fromDb(l.credit), 0n);

    expect(debitOf(PAYROLL_RUN_ACCOUNTS.salaryExpense.code)).toBe(toMinor(slip.grossPay));
    expect(creditOf(PAYROLL_RUN_ACCOUNTS.salariesPayable.code)).toBe(toMinor(slip.netPay));
    expect(creditOf(PAYROLL_RUN_ACCOUNTS.wageTaxPayable.code)).toBe(toMinor(slip.incomeTax));

    expect(hasAmountInPdfText(extracted, slip.grossPay)).toBe(true);
    expect(hasAmountInPdfText(extracted, slip.netPay)).toBe(true);
    expect(hasAmountInPdfText(extracted, slip.insuranceDeduction)).toBe(true);
    if (slip.incomeTax > 0) {
      expect(hasAmountInPdfText(extracted, slip.incomeTax)).toBe(true);
    }

    // Tenant isolation under roxira_app + FORCE RLS: T2 cannot download T1's payslip PDF.
    await expect(runs.payslipsPdf(T2, posted.id)).rejects.toThrow(NotFoundException);
    await expect(runs.payslipsPdf(T2, posted.id, slip.id)).rejects.toThrow(
      NotFoundException,
    );
  });
});
