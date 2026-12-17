import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';

/**
 * #1650 S2: Atomic 24-hour import batch rollback over HTTP:
 * - Happy path: persist Sepidar cutover -> rollback within 24 h -> 200 & pre-import state restored.
 * - Refusal path: replay rollback -> 409; locked period on second cutover batch -> 409.
 */
test.describe('S2 · import batch rollback happy path & 409 refusal (#1650)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S2 rollback spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
    );
  });

  async function apiPost<T>(
    page: Page,
    token: string,
    route: string,
    data: unknown,
    expectedStatus: number,
  ): Promise<T> {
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

  test('rolls back a cutover batch cleanly and refuses with 409 when replayed or period is locked', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s2_rollback_${suffix}@example.com`,
        username: `s2rb_${suffix}`,
        password,
        displayName: 'S2 Rollback Tester',
        organizationName: `شرکت تست بازگردانی ورود ${suffix}`,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'enterprise-hub/accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);

    const accountsBefore = await apiGet<Array<{ code: string }>>(
      page,
      token,
      'enterprise-hub/accounting/accounts',
    );

    const persisted = await apiPost<{ migrationBatchId?: string }>(
      page,
      token,
      'enterprise-hub/data-import/sepidar/persist',
      { useSynthetic: true, openingDate: '2026-03-21' },
      200,
    );
    expect(persisted.migrationBatchId, 'sepidar persist returns migrationBatchId').toBeTruthy();
    const firstBatchId = persisted.migrationBatchId!;

    const accountsAfterPersist = await apiGet<Array<{ code: string }>>(
      page,
      token,
      'enterprise-hub/accounting/accounts',
    );
    expect(accountsAfterPersist.length).toBeGreaterThan(accountsBefore.length);

    // 1. Happy path: rollback restores pre-import accounts
    const rollback = await apiPost<{
      batchId: string;
      reversedVouchers: number;
      deletedRows: number;
    }>(
      page,
      token,
      `enterprise-hub/data-import/batches/${firstBatchId}/rollback`,
      {},
      200,
    );
    expect(rollback.batchId).toBe(firstBatchId);
    expect(rollback.reversedVouchers).toBeGreaterThanOrEqual(1);
    expect(rollback.deletedRows).toBeGreaterThan(0);

    const accountsAfterRollback = await apiGet<Array<{ code: string; balance?: string }>>(
      page,
      token,
      'enterprise-hub/accounting/accounts',
    );
    expect(accountsAfterRollback.length).toBeLessThan(accountsAfterPersist.length);
    for (const acc of accountsAfterRollback) {
      expect(Number(acc.balance ?? 0)).toBe(0);
    }

    // Replaying rollback on an already rolled-back batch refuses with 409
    await apiPost(
      page,
      token,
      `enterprise-hub/data-import/batches/${firstBatchId}/rollback`,
      {},
      409,
    );

    // 2. Refusal path: lock period after a new cutover -> rollback returns 409
    const secondPersist = await apiPost<{ migrationBatchId?: string }>(
      page,
      token,
      'enterprise-hub/data-import/sepidar/persist',
      { useSynthetic: true, openingDate: '2026-03-21' },
      200,
    );
    expect(secondPersist.migrationBatchId).toBeTruthy();
    await apiPost(
      page,
      token,
      'enterprise-hub/accounting/period-locks',
      { periodStart: '2026-03-01', periodEnd: '2026-03-31', reason: 'S2 rollback lock' },
      201,
    );
    await apiPost(
      page,
      token,
      `enterprise-hub/data-import/batches/${secondPersist.migrationBatchId!}/rollback`,
      {},
      409,
    );
  });
});
