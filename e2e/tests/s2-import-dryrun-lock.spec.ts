import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';
import { rials } from './m1/import-ui';

/**
 * #1473 S2: Sepidar dry-run preview (rollback), commit reconciliation, and locked-period refusal (423) over HTTP.
 */
test.describe('S2 · import dry-run preview & locked-period refusal (#1473)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S2 import dry-run spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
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

  test('dry-run rolls back cleanly, persist commits balanced opening data, and locked period rejects with 423', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s2_dryrun_${suffix}@example.com`,
        username: `s2_${suffix}`,
        password,
        displayName: 'S2 DryRun Tester',
        organizationName: `شرکت تست پیش‌نمایش ورود ${suffix}`,
        acceptTerms: true,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);

    const accountsBefore = await apiGet<Array<{ code: string }>>(page, token, 'enterprise-hub/accounting/accounts');

    // 1. Dry-run preview returns balanced report and rolls back
    const dryRun = await apiPost<{
      dryRun: boolean;
      rolledBack: boolean;
      readyToCommit: boolean;
      counts: {
        accounts: { wouldInsert: number };
        parties: { wouldInsert: number };
        items: { wouldInsert: number };
      };
      openingTrialBalance: {
        balanced: boolean;
        totalDebitMinor: string;
        totalCreditMinor: string;
      };
    }>(
      page,
      token,
      'enterprise-hub/data-import/dry-run/sepidar',
      { useSynthetic: true, openingDate: '2026-03-21' },
      200,
    );
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.rolledBack).toBe(true);
    expect(dryRun.readyToCommit).toBe(true);
    expect(dryRun.openingTrialBalance.balanced).toBe(true);
    expect(dryRun.openingTrialBalance.totalDebitMinor).toBe(dryRun.openingTrialBalance.totalCreditMinor);
    expect(dryRun.counts.accounts.wouldInsert).toBeGreaterThan(0);

    const accountsAfterDryRun = await apiGet<Array<{ code: string }>>(page, token, 'enterprise-hub/accounting/accounts');
    expect(accountsAfterDryRun.length, 'dry-run rolled back all account inserts').toBe(accountsBefore.length);

    // 2. Persist commits the data
    await apiPost(
      page,
      token,
      'enterprise-hub/data-import/sepidar/persist',
      { useSynthetic: true, openingDate: '2026-03-21' },
      200,
    );
    const accountsAfterPersist = await apiGet<Array<{ code: string }>>(
      page,
      token,
      'enterprise-hub/accounting/accounts',
    );
    expect(accountsAfterPersist.length).toBeGreaterThan(accountsBefore.length);

    // 3. Locked period rejects Sepidar persist with 423
    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/period-locks',
      { periodStart: '2026-07-01', periodEnd: '2026-07-31', reason: 'S2 lock check' },
      201,
    );
    const lockedRes = await page.request.post('/api/backend/enterprise-hub/data-import/sepidar/persist', {
      headers: { Authorization: `Bearer ${token}` },
      data: { useSynthetic: true, openingDate: '2026-07-15' },
    });
    expect(lockedRes.status(), `locked-period persist: ${await lockedRes.text()}`).toBe(423);
  });

  test('commits .xlsx parties and .dbf journal lines and reconciles inserted rows and ledger totals', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s2_formats_${suffix}@example.com`,
        username: `s2fmt_${suffix}`,
        password,
        displayName: 'S2 Formats Commit Tester',
        organizationName: `شرکت تست ثبت اکسل و DBF ${suffix}`,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);

    // Ensure the DBF journal account codes (1101, 4101, 5101) exist on this tenant.
    const existingAccounts = await apiGet<Array<{ code: string }>>(page, token, 'enterprise-hub/accounting/accounts');
    const existingCodes = new Set(existingAccounts.map((a) => a.code));
    for (const acct of [
      { code: '1101', name: 'بانک نمونه', accountType: 'ASSET' },
      { code: '4101', name: 'فروش نمونه', accountType: 'REVENUE' },
      { code: '5101', name: 'هزینه نمونه', accountType: 'EXPENSE' },
    ]) {
      if (!existingCodes.has(acct.code)) {
        await apiPost(page, token, 'enterprise-hub/accounting/accounts', acct, 201);
      }
    }

    // 1. XLSX parties preview -> commit -> reconcile against GET parties
    const xlsxPath = path.resolve(__dirname, '../fixtures/sample-company/customers-suppliers.xlsx');
    const xlsxPreviewRes = await page.request.post('/api/backend/enterprise-hub/data-import/parties/preview', {
      headers: { Authorization: `Bearer ${token}` },
      multipart: {
        file: {
          name: 'customers-suppliers.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          buffer: fs.readFileSync(xlsxPath),
        },
      },
    });
    const xlsxPreviewText = await xlsxPreviewRes.text();
    expect(xlsxPreviewRes.status(), `XLSX preview: ${xlsxPreviewText}`).toBe(200);
    const xlsxPreview = JSON.parse(xlsxPreviewText) as { uploadId: string; rowCount: number };
    expect(xlsxPreview.rowCount).toBe(50);

    const xlsxCommit = await apiPost<{
      batchId: string;
      inserted: number;
      skippedDuplicates: number;
      failed: unknown[];
    }>(
      page,
      token,
      'enterprise-hub/data-import/commit',
      {
        uploadId: xlsxPreview.uploadId,
        entity: 'parties',
        mapping: {
          'کد طرف حساب': 'code',
          'نقش': 'role',
          'نام و نام خانوادگی': 'name',
          'شرکت': null,
          'رایانامه': 'email',
          'تلفن': 'phone',
          'شناسه ملی / کد اقتصادی آزمایشی': 'nationalId',
          'مرحله فروش': null,
          'ارزش برآوردی (ریال)': null,
          'توضیحات': null,
        },
      },
      200,
    );
    expect(xlsxCommit.batchId).toBeTruthy();
    expect(xlsxCommit.inserted).toBe(48);
    expect(xlsxCommit.skippedDuplicates).toBe(2);
    expect(xlsxCommit.failed).toEqual([]);

    const parties = await apiGet<{ total: number; data: Array<{ code: string; role: string }> }>(
      page,
      token,
      'enterprise-hub/parties?limit=200',
    );
    expect(parties.total).toBe(48);
    expect(parties.data.filter((p) => p.role === 'customer')).toHaveLength(29);
    expect(parties.data.filter((p) => p.role === 'supplier')).toHaveLength(19);

    // 2. DBF journal lines preview -> commit -> reconcile posted vouchers and account balances
    const dbfPath = path.resolve(
      __dirname,
      '../../output_apps/enterprise_hub/modules/data_import/__fixtures__/formats/journal.dbf',
    );
    const dbfPreviewRes = await page.request.post(
      '/api/backend/enterprise-hub/data-import/accounting-journal-lines/preview',
      {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          file: {
            name: 'journal.dbf',
            mimeType: 'application/octet-stream',
            buffer: fs.readFileSync(dbfPath),
          },
        },
      },
    );
    const dbfPreviewText = await dbfPreviewRes.text();
    expect(dbfPreviewRes.status(), `DBF preview: ${dbfPreviewText}`).toBe(200);
    const dbfPreview = JSON.parse(dbfPreviewText) as { uploadId: string; rowCount: number };
    expect(dbfPreview.rowCount).toBe(4);

    const dbfCommit = await apiPost<{
      batchId: string;
      inserted: number;
      skippedDuplicates: number;
      failed: unknown[];
    }>(
      page,
      token,
      'enterprise-hub/data-import/commit',
      {
        uploadId: dbfPreview.uploadId,
        entity: 'accounting-journal-lines',
        mapping: {
          VOUCHER: 'voucherNo',
          DATE: null,
          ACCOUNT: 'accountCode',
          DEBIT: 'debitRial',
          CREDIT: 'creditRial',
        },
      },
      200,
    );
    expect(dbfCommit.batchId).toBeTruthy();
    expect(dbfCommit.inserted).toBe(4);
    expect(dbfCommit.skippedDuplicates).toBe(0);
    expect(dbfCommit.failed).toEqual([]);

    const entries = await apiGet<{
      data: Array<{ entryNumber: string; status: string; totalDebit: string | number; totalCredit: string | number }>;
    }>(page, token, 'enterprise-hub/accounting/journal-entries?limit=20');
    const jv1 = entries.data.find((e) => e.entryNumber.startsWith('PKG-JV-1-'));
    const jv2 = entries.data.find((e) => e.entryNumber.startsWith('PKG-JV-2-'));
    expect(jv1, 'JV-1 voucher committed from DBF').toBeDefined();
    expect(jv2, 'JV-2 voucher committed from DBF').toBeDefined();
    expect(jv1!.status).toBe('POSTED');
    expect(jv2!.status).toBe('POSTED');
    expect(rials(jv1!.totalDebit)).toBe(5_000_000n);
    expect(rials(jv1!.totalCredit)).toBe(5_000_000n);
    expect(rials(jv2!.totalDebit)).toBe(1_200_000n);
    expect(rials(jv2!.totalCredit)).toBe(1_200_000n);

    const accountsAfter = await apiGet<Array<{ code: string; balance: string | number }>>(
      page,
      token,
      'enterprise-hub/accounting/accounts',
    );
    const bal = (code: string) => rials(accountsAfter.find((a) => a.code === code)!.balance);
    expect(bal('1101'), '1101 net = +5,000,000 - 1,200,000').toBe(3_800_000n);
    expect(bal('4101'), '4101 credit = -5,000,000').toBe(-5_000_000n);
    expect(bal('5101'), '5101 debit = +1,200,000').toBe(1_200_000n);
  });
});
