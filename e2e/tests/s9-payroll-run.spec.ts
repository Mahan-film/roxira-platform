import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';

/**
 * #1473 S9: Monthly payroll run, balanced ledger voucher, payslip PDF, and statutory exports over HTTP.
 *
 * Signs up a fresh tenant against the local sandbox, applies the iran-trading chart,
 * creates an employee and active contract, calculates and posts a monthly payroll run,
 * verifies reconciliation against the real ledger, and fetches insurance-list, wage-tax-files,
 * and payslips-pdf exports.
 */
test.describe('S9 · payroll run & statutory exports (#1473)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S9 payroll spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
    );
  });

  async function apiPost<T>(page: Page, token: string, route: string, data: unknown, expectedStatus: number): Promise<T> {
    const res = await page.request.post(`/api/backend/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
      data,
    });
    const text = await res.text();
    expect(res.status(), `POST ${route}: ${text}`).toBe(expectedStatus);
    return JSON.parse(text) as T;
  }

  async function apiGet<T>(page: Page, token: string, route: string): Promise<T> {
    const res = await page.request.get(`/api/backend/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    expect(res.status(), `GET ${route}: ${text}`).toBe(200);
    return JSON.parse(text) as T;
  }

  test('monthly payroll run posts a balanced voucher and generates statutory exports and payslip PDF', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s9_hr_${suffix}@example.com`,
        username: `s9_${suffix}`,
        password,
        displayName: 'S9 Payroll Tester',
        organizationName: `شرکت تست حقوق ${suffix}`,
        acceptTerms: true,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/chart-templates/iran-trading/apply', {}, 200);
    await apiPost(page, token, 'enterprise-hub/accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);

    const employee = await apiPost<{ id: number }>(
      page,
      token,
      'enterprise-hub/hr/employees',
      {
        employeeNumber: 'S9-EMP-01',
        firstName: 'مریم',
        lastName: 'کریمی',
        nationalId: '0012345679',
        gender: 'FEMALE',
        mobile: '09120000000',
        jobTitle: 'کارمند',
        department: 'مالی',
        maritalStatus: 'SINGLE',
        hireDate: '2026-03-21',
        insuranceNumber: '12345678',
      },
      201,
    );

    await apiPost<{ id: number }>(
      page,
      token,
      'enterprise-hub/hr/contracts',
      {
        employeeId: employee.id,
        contractNumber: 'S9-CT-01',
        startDate: '2026-03-21',
        baseSalary: 900_000_000,
        housingAllowance: 30_000_000,
        foodAllowance: 22_000_000,
      },
      201,
    );

    const draftRun = await apiPost<{
      id: number;
      status: string;
      employeeCount: number;
      totalGross: number;
      totalNet: number;
    }>(
      page,
      token,
      'enterprise-hub/hr/payroll-runs',
      { periodYear: 1405, periodMonth: 1 },
      200,
    );
    expect(draftRun.status).toBe('DRAFT');
    expect(draftRun.employeeCount).toBe(1);
    expect(draftRun.totalGross).toBeGreaterThan(0);
    expect(draftRun.totalNet).toBeGreaterThan(0);

    const postedRun = await apiPost<{
      id: number;
      status: string;
      journalEntryId: number | null;
      journalEntryNumber: string | null;
      totalGross: number;
      totalIncomeTax: number;
      totalNet: number;
    }>(page, token, `enterprise-hub/hr/payroll-runs/${draftRun.id}/post`, {}, 200);
    expect(postedRun.status).toBe('POSTED');
    expect(postedRun.journalEntryId).not.toBeNull();
    expect(postedRun.journalEntryNumber).toBeTruthy();

    const recon = await apiGet<{
      ok: boolean;
      problems: string[];
      debitTotal: number;
      creditTotal: number;
    }>(page, token, `enterprise-hub/hr/payroll-runs/${postedRun.id}/reconciliation`);
    expect(recon.ok).toBe(true);
    expect(recon.problems).toEqual([]);
    expect(recon.debitTotal).toBeGreaterThan(0);
    expect(recon.debitTotal).toBe(recon.creditTotal);

    const ins = await apiGet<{
      workshopFileName: string;
      workersFileName: string;
      workshopDbf: string;
      workersDbf: string;
    }>(
      page,
      token,
      `enterprise-hub/hr/payroll-runs/${postedRun.id}/insurance-list?workshopCode=1234567890&workshopName=TestWorkshop&employerName=TestEmployer`,
    );
    expect(ins.workshopFileName).toBe('DSKKAR00.csv');
    expect(ins.workersFileName).toBe('DSKWOR00.csv');
    expect(ins.workshopDbf.length).toBeGreaterThan(0);
    expect(ins.workersDbf.length).toBeGreaterThan(0);

    const tax = await apiGet<{
      wpFileName: string;
      whFileName: string;
      totalGross: number;
      totalTax: number;
    }>(page, token, `enterprise-hub/hr/payroll-runs/${postedRun.id}/wage-tax-files?listType=MAIN`);
    expect(tax.wpFileName).toBeTruthy();
    expect(tax.whFileName).toBeTruthy();
    expect(tax.totalGross).toBe(postedRun.totalGross);
    expect(tax.totalTax).toBe(postedRun.totalIncomeTax);

    const pdfRes = await page.request.get(
      `/api/backend/enterprise-hub/hr/payroll-runs/${postedRun.id}/payslips-pdf`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(pdfRes.status(), 'payslips-pdf returns 200').toBe(200);
    expect(pdfRes.headers()['content-type']).toContain('application/pdf');
    const pdfBytes = await pdfRes.body();
    expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const PERSIAN_DIGIT_CHARS = '۰۱۲۳۴۵۶۷۸۹';
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes), verbosity: 0 }).promise;
    const items: string[] = [];
    for (let p = 1; p <= doc.numPages; p += 1) {
      const content = await (await doc.getPage(p)).getTextContent();
      for (const item of content.items) {
        if ('str' in item && item.str !== '') items.push(item.str);
      }
    }
    const pdfMoney = (item: string): bigint | null => {
      if (!new RegExp(`^[${PERSIAN_DIGIT_CHARS}٬]+$`).test(item)) return null;
      const ascii = [...item]
        .filter((c) => c !== '٬')
        .map((c) => PERSIAN_DIGIT_CHARS.indexOf(c))
        .join('');
      return BigInt(ascii);
    };
    const norm = (s: string) => s.replace(/[\u200c\s()]/g, '').normalize('NFC');
    const amountsAfterLabel = (label: string): bigint[] => {
      const at = items.findIndex((s) => norm(s) === norm(label));
      expect(at, `payslip PDF contains label "${label}"`).toBeGreaterThanOrEqual(0);
      const out: bigint[] = [];
      for (let i = at + 1; i < items.length; i += 1) {
        if (items[i] === '(' || items[i] === ')') continue;
        const v = pdfMoney(items[i]);
        if (v === null) break;
        out.push(v);
      }
      return out;
    };

    expect(items).toContain('S9-EMP-01');
    expect(items).toContain('0012345679');
    expect(amountsAfterLabel('حقوق مبنا')[0]).toBe(900_000_000n);
    expect(amountsAfterLabel('جمع ناخالص')[0]).toBe(BigInt(Math.round(postedRun.totalGross)));
    expect(amountsAfterLabel('خالص پرداختی')[0]).toBe(BigInt(Math.round(postedRun.totalNet)));
    if (postedRun.totalIncomeTax > 0) {
      expect(amountsAfterLabel('مالیات حقوق')[0]).toBe(BigInt(Math.round(postedRun.totalIncomeTax)));
    }

    // Cross-tenant isolation: another company gets 404 for this tenant's payslips PDF.
    const otherRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s9_hr_other_${suffix}@example.com`,
        username: `s9other_${suffix}`,
        password,
        displayName: 'S9 Other Tenant',
        organizationName: `شرکت رقیب حقوق ${suffix}`,
      },
    });
    expect(otherRes.status()).toBe(201);
    const otherToken = (JSON.parse(await otherRes.text()) as { accessToken: string }).accessToken;
    const crossPdf = await page.request.get(
      `/api/backend/enterprise-hub/hr/payroll-runs/${postedRun.id}/payslips-pdf`,
      { headers: { Authorization: `Bearer ${otherToken}` } },
    );
    expect(crossPdf.status(), 'cross-tenant payslips-pdf must return 404').toBe(404);
  });
});
