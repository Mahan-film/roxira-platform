import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';
import { rials } from './m1/import-ui';

/**
 * #1473 S11: Multi-column trial balance (2/4/6/8), cash flow reconciliation, and cost-centre roll-up over HTTP.
 */
test.describe('S11 · multi-column trial balance, cash flow & cost-centre reports (#1473)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S11 reports spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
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

  test('2/4/6/8-column trial balance, cash flow statement, and cost-centre endpoint reconcile to posted vouchers', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s11_rep_${suffix}@example.com`,
        username: `s11_${suffix}`,
        password,
        displayName: 'S11 Reports Tester',
        organizationName: `شرکت تست گزارش‌های مالی ${suffix}`,
        acceptTerms: true,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/chart-templates/iran-trading/apply', {}, 200);
    const fy = await apiPost<{ id: number }>(
      page,
      token,
      'enterprise-hub/accounting/fiscal-years',
      { ...FISCAL_YEAR_1405 },
      201,
    );

    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/journal-entries',
      {
        entryNumber: 'S11-V1',
        date: '2026-06-02T12:00:00.000Z',
        description: 'Capital injection',
        lines: [
          { accountCode: '1011', debit: '50000000', credit: '0' },
          { accountCode: '3010', debit: '0', credit: '50000000' },
        ],
      },
      201,
    );
    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/journal-entries',
      {
        entryNumber: 'S11-V2',
        date: '2026-06-03T12:00:00.000Z',
        description: 'Rent expense',
        lines: [
          { accountCode: '5020', debit: '10000000', credit: '0' },
          { accountCode: '1011', debit: '0', credit: '10000000' },
        ],
      },
      201,
    );

    for (const columns of [2, 4, 6, 8] as const) {
      const tb = await apiGet<{
        balanced: boolean;
        totals: { endingDebit: string | number; endingCredit: string | number };
      }>(page, token, `enterprise-hub/accounting/reports/trial-balance?columns=${columns}&fiscalYearId=${fy.id}`);
      expect(tb.balanced, `${columns}-col trial balance balanced`).toBe(true);
      expect(rials(tb.totals.endingDebit), `${columns}-col endingDebit === endingCredit`).toBe(
        rials(tb.totals.endingCredit),
      );
      expect(rials(tb.totals.endingDebit)).toBe(50_000_000n);
    }

    const cf = await apiGet<{
      openingCash: string | number;
      netChange: string | number;
      closingCash: string | number;
      checks: Array<{ key: string; ok: boolean }>;
    }>(page, token, `enterprise-hub/accounting/reports/cash-flow?fiscalYearId=${fy.id}`);
    for (const check of cf.checks) {
      expect(check.ok, `cash-flow check ${check.key}`).toBe(true);
    }
    expect(rials(cf.closingCash)).toBe(rials(cf.openingCash) + rials(cf.netChange));
    expect(rials(cf.closingCash)).toBe(40_000_000n);

    await apiGet<unknown>(
      page,
      token,
      `enterprise-hub/accounting/reports/trial-balance-by-cost-centre?fiscalYearId=${fy.id}`,
    );
  });

  test('cost-centre trial balance rolls child centres into parent totals without double-counting and ignores drafts', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s11_cc_${suffix}@example.com`,
        username: `s11cc_${suffix}`,
        password,
        displayName: 'S11 Cost Centre Tester',
        organizationName: `شرکت تست مرکز هزینه ${suffix}`,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/chart-templates/iran-trading/apply', {}, 200);
    const fy = await apiPost<{ id: number }>(
      page,
      token,
      'enterprise-hub/accounting/fiscal-years',
      { ...FISCAL_YEAR_1405 },
      201,
    );

    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/dimensions',
      { kind: 'COST_CENTER', code: 'CC-100', name: 'واحد فروش' },
      201,
    );
    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/dimensions',
      { kind: 'COST_CENTER', code: 'CC-110', name: 'شعبه یک', parentCode: 'CC-100' },
      201,
    );
    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/dimensions',
      { kind: 'COST_CENTER', code: 'CC-200', name: 'اداری' },
      201,
    );

    const postExpense = (entryNumber: string, amount: string, costCenterCode: string, status: 'POSTED' | 'DRAFT' = 'POSTED') =>
      apiPost(
        page,
        token,
        'enterprise-hub/accounting/journal-entries',
        {
          entryNumber,
          date: '2026-06-05T12:00:00.000Z',
          description: `Cost centre ${entryNumber}`,
          status,
          lines: [
            { accountCode: '5020', debit: amount, credit: '0', costCenterCode },
            { accountCode: '1011', debit: '0', credit: amount },
          ],
        },
        201,
      );

    await postExpense('S11-CC-1', '10000000', 'CC-110');
    await postExpense('S11-CC-2', '4000000', 'CC-100');
    await postExpense('S11-CC-3', '2000000', 'CC-200');
    // Draft voucher must never enter the cost-centre roll-up.
    await postExpense('S11-CC-DRAFT', '99000000', 'CC-110', 'DRAFT');

    interface CostCentreReport {
      costCenterCode: string | null;
      balanced: boolean | null;
      totals: { endingDebit: string | number; endingCredit: string | number };
      centres: Array<{
        code: string | null;
        parentCode: string | null;
        depth: number;
        totals: { endingDebit: string | number; endingCredit: string | number };
      }>;
    }

    const full = await apiGet<CostCentreReport>(
      page,
      token,
      `enterprise-hub/accounting/reports/trial-balance-by-cost-centre?fiscalYearId=${fy.id}`,
    );
    expect(full.balanced).toBe(true);
    expect(full.centres.map((c) => [c.code, c.depth, c.parentCode])).toEqual([
      ['CC-100', 0, null],
      ['CC-110', 1, 'CC-100'],
      ['CC-200', 0, null],
      [null, 0, null],
    ]);
    const centreByCode = (code: string | null) => full.centres.find((c) => c.code === code)!;
    expect(rials(centreByCode('CC-110').totals.endingDebit), 'child CC-110 debit').toBe(10_000_000n);
    expect(rials(centreByCode('CC-100').totals.endingDebit), 'parent CC-100 rolls up CC-110 + CC-100').toBe(
      14_000_000n,
    );
    expect(rials(centreByCode('CC-200').totals.endingDebit), 'sibling CC-200 debit').toBe(2_000_000n);
    expect(rials(centreByCode(null).totals.endingCredit), 'unassigned credit lines total 16M').toBe(16_000_000n);
    expect(rials(full.totals.endingDebit), 'overall debit does not double-count CC-110').toBe(16_000_000n);
    expect(rials(full.totals.endingCredit)).toBe(16_000_000n);

    const ledgerTb = await apiGet<{
      balanced: boolean;
      totals: { endingDebit: string | number; endingCredit: string | number };
    }>(page, token, `enterprise-hub/accounting/reports/trial-balance?columns=6&fiscalYearId=${fy.id}`);
    expect(ledgerTb.balanced).toBe(true);
    expect(rials(full.totals.endingDebit)).toBe(rials(ledgerTb.totals.endingDebit));
    expect(rials(full.totals.endingCredit)).toBe(rials(ledgerTb.totals.endingCredit));

    const filtered = await apiGet<CostCentreReport>(
      page,
      token,
      `enterprise-hub/accounting/reports/trial-balance-by-cost-centre?fiscalYearId=${fy.id}&costCenterCode=CC-100`,
    );
    expect(filtered.costCenterCode).toBe('CC-100');
    expect(filtered.balanced).toBeNull();
    expect(filtered.centres.map((c) => c.code)).toEqual(['CC-100', 'CC-110']);
    expect(rials(filtered.totals.endingDebit), 'filtered subtree CC-100 totals 14M').toBe(14_000_000n);
  });
});
