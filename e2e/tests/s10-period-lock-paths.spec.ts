import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';

/**
 * #1473 S10: Locked-period 423 refusal across petty cash, cheques, and Sepidar import over HTTP.
 *
 * Signs up a fresh tenant against the local sandbox, applies iran-trading chart and creates
 * fiscal year 1405, creates a petty cash fund before locking July 2026, then verifies that
 * petty cash charge, cheque registration, and Sepidar import dated inside the locked period
 * all return HTTP 423 Locked.
 */
test.describe('S10 · locked-period 423 refusal across petty cash, cheques, and import (#1473)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S10 period-lock spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
    );
  });

  async function apiPost(page: Page, token: string, route: string, data: unknown) {
    return page.request.post(`/api/backend/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
      data,
    });
  }

  test('petty cash charge, cheque registration, and Sepidar import into a locked period return 423', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s10_lock_${suffix}@example.com`,
        username: `s10_${suffix}`,
        password,
        displayName: 'S10 Lock Tester',
        organizationName: `شرکت تست قفل دوره ${suffix}`,
        acceptTerms: true,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    const chartRes = await apiPost(page, token, 'enterprise-hub/accounting/chart-templates/iran-trading/apply', {});
    expect(chartRes.status()).toBe(200);

    const fyRes = await apiPost(page, token, 'enterprise-hub/accounting/fiscal-years', { ...FISCAL_YEAR_1405 });
    expect(fyRes.status()).toBe(201);

    const fundRes = await apiPost(page, token, 'enterprise-hub/accounting/petty-cash/funds', {
      name: 'تنخواه تست قفل',
      custodianName: 'کاربر تست',
      imprestAmount: '10000000',
    });
    expect(fundRes.status(), await fundRes.text()).toBe(201);
    const fund = JSON.parse(await fundRes.text()) as { id: number };

    const lockRes = await apiPost(page, token, 'enterprise-hub/accounting/period-locks', {
      periodStart: '2026-07-01',
      periodEnd: '2026-07-31',
      reason: 'S10 locked-period write refusal test',
    });
    expect(lockRes.status(), await lockRes.text()).toBe(201);

    // 1. Petty cash charge in locked period -> 423
    const pcChargeRes = await apiPost(page, token, `enterprise-hub/accounting/petty-cash/funds/${fund.id}/charge`, {
      amount: '2000000',
      date: '2026-07-15',
      accountCode: '1012',
      description: 'Locked period charge attempt',
    });
    expect(pcChargeRes.status(), `petty cash charge: ${await pcChargeRes.text()}`).toBe(423);

    // 2. Cheque registration in locked period -> 423
    const chequeRes = await apiPost(page, token, 'enterprise-hub/cheques', {
      direction: 'RECEIVED',
      chequeNumber: 'CHK-423-01',
      amount: '5000000',
      issueDate: '2026-07-15',
      dueDate: '2026-08-15',
      partyName: 'مشتری تست قفل',
    });
    expect(chequeRes.status(), `cheque create: ${await chequeRes.text()}`).toBe(423);

    // 3. Sepidar import in locked period -> 423
    const importRes = await apiPost(page, token, 'enterprise-hub/data-import/sepidar/persist', {
      useSynthetic: true,
      openingDate: '2026-07-15',
    });
    expect(importRes.status(), `sepidar persist: ${await importRes.text()}`).toBe(423);
  });
});
