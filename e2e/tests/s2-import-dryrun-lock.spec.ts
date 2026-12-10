import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';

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
});
