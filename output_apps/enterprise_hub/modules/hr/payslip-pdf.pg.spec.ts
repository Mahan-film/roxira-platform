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
 * parsing the per-font ToUnicode CMaps (beginbfchar / beginbfrange, incl. the array form pdfkit emits),
 * and decoding the hex strings of each TJ text operator with the font selected by the preceding Tf.
 */
function extractPdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  // Split into indirect objects; inflate FlateDecode stream bodies.
  const objects = new Map<number, { dict: string; stream: string | null }>();
  for (const m of raw.matchAll(/(\d+) 0 obj([\s\S]*?)endobj/g)) {
    const body = m[2];
    const streamAt = body.indexOf('stream');
    if (streamAt === -1) {
      objects.set(Number(m[1]), { dict: body, stream: null });
      continue;
    }
    const dict = body.slice(0, streamAt);
    const bodyStart = m.index + m[0].indexOf(body);
    let start = bodyStart + streamAt + 6;
    if (raw[start] === '\r' && raw[start + 1] === '\n') start += 2;
    else if (raw[start] === '\n') start += 1;
    const end = bodyStart + body.lastIndexOf('endstream');
    const slice = pdf.subarray(start, end);
    let text: string;
    try {
      text = zlib.inflateSync(slice).toString('latin1');
    } catch {
      text = slice.toString('latin1');
    }
    objects.set(Number(m[1]), { dict, stream: text });
  }

  const decodeUtf16Hex = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  };

  // One ToUnicode CMap per font: glyph ids repeat between fonts, so maps must not be merged.
  const parseCmap = (cmapText: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const p of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
        map.set(p[1].toUpperCase(), decodeUtf16Hex(p[2].replace(/\s+/g, '')));
      }
    }
    for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const p of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f\s]+>)/g)) {
        const lo = parseInt(p[1], 16);
        const hi = parseInt(p[2], 16);
        const width = p[1].length;
        const key = (n: number): string => n.toString(16).toUpperCase().padStart(width, '0');
        if (p[3].startsWith('[')) {
          const targets = [...p[3].matchAll(/<([0-9A-Fa-f\s]+)>/g)].map((t) =>
            t[1].replace(/\s+/g, ''),
          );
          for (let n = lo; n <= hi && n - lo < targets.length; n += 1) {
            map.set(key(n), decodeUtf16Hex(targets[n - lo]));
          }
        } else {
          const base = parseInt(p[3].slice(1, -1).trim(), 16);
          for (let n = lo; n <= hi; n += 1) map.set(key(n), String.fromCharCode(base + n - lo));
        }
      }
    }
    return map;
  };

  // Font resource name (/F2) -> its ToUnicode map, via the font object /ToUnicode reference.
  const fontMaps = new Map<string, Map<string, string>>();
  for (const { dict } of objects.values()) {
    for (const f of dict.matchAll(/\/(F\d+)\s+(\d+) 0 R/g)) {
      const fontDict = objects.get(Number(f[2]))?.dict ?? '';
      const to = /\/ToUnicode\s+(\d+) 0 R/.exec(fontDict);
      const cmapStream = to ? objects.get(Number(to[1]))?.stream : null;
      if (cmapStream) fontMaps.set(f[1], parseCmap(cmapStream));
    }
  }

  const lines: string[] = [];
  for (const { stream } of objects.values()) {
    if (!stream || !stream.includes(' TJ')) continue;
    let current: Map<string, string> | undefined;
    for (const line of stream.split('\n')) {
      const tf = /^\/(F\d+)\s+[\d.]+\s+Tf/.exec(line);
      if (tf) {
        current = fontMaps.get(tf[1]);
        continue;
      }
      if (!current || !line.endsWith('TJ')) continue;
      let decoded = '';
      for (const h of line.matchAll(/<([0-9A-Fa-f]+)>/g)) {
        const hex = h[1].toUpperCase();
        for (let i = 0; i + 4 <= hex.length; i += 4) decoded += current.get(hex.slice(i, i + 4)) ?? '';
      }
      if (decoded) lines.push(decoded);
    }
  }
  return lines.join(' ');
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
