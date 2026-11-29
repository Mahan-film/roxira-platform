import * as crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../app/fixtures';
import { FISCAL_YEAR_1405 } from './m1/accountant-day-expected';

/**
 * #1473 S7: Hash-chained audit log verification over HTTP.
 *
 * Signs up a fresh tenant against the local sandbox, posts and reverses a balanced
 * journal entry, then verifies via GET /api/backend/enterprise-hub/org/audit and
 * GET /api/backend/enterprise-hub/org/audit/verify that ledger events are appended
 * to the tenant's hash chain with zero missing or broken entries.
 */
test.describe('S7 · hash-chained audit verify (#1473)', () => {
  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `S7 audit-chain spec writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to localhost)`,
    );
  });

  async function apiPost<T>(page: Page, token: string, route: string, data: unknown, expectedStatus: number): Promise<T> {
    const res = await page.request.post(`/api/backend/enterprise-hub/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
      data,
    });
    const text = await res.text();
    expect(res.status(), `POST ${route}: ${text}`).toBe(expectedStatus);
    return JSON.parse(text) as T;
  }

  async function apiGet<T>(page: Page, token: string, route: string): Promise<T> {
    const res = await page.request.get(`/api/backend/enterprise-hub/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    expect(res.status(), `GET ${route}: ${text}`).toBe(200);
    return JSON.parse(text) as T;
  }

  test('posting and reversing a voucher extends the hash-chained audit log and passes verify', async ({ page }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const signupRes = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `s7_audit_${suffix}@example.com`,
        username: `s7_${suffix}`,
        password,
        displayName: 'S7 Audit Tester',
        organizationName: `شرکت تست ممیزی ${suffix}`,
      },
    });
    const signupText = await signupRes.text();
    expect(signupRes.status(), `POST auth/signup: ${signupText.replace(password, '***')}`).toBe(201);
    const { accessToken } = JSON.parse(signupText) as { accessToken?: string };
    expect(accessToken, 'signup returns accessToken').toBeTruthy();
    const token = accessToken!;

    await apiPost(page, token, 'accounting/chart-templates/iran-trading/apply', {}, 200);
    await apiPost(page, token, 'accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);

    const posted = await apiPost<{ id: number; status: string; permanentNumber: string | null }>(
      page,
      token,
      'accounting/journal-entries',
      {
        entryNumber: 'S7-AUD-01',
        date: '2026-06-02T12:00:00.000Z',
        description: 'S7 hash chain test voucher',
        lines: [
          { accountCode: '1011', debit: '5000000', credit: '0' },
          { accountCode: '3010', debit: '0', credit: '5000000' },
        ],
      },
      201,
    );
    expect(posted.status).toBe('POSTED');
    expect(posted.permanentNumber).not.toBeNull();

    const reversed = await apiPost<{ id: number; status: string }>(
      page,
      token,
      `accounting/journal-entries/${posted.id}/reverse`,
      { date: '2026-06-03T12:00:00.000Z', reason: 'S7 audit verify reversal' },
      201,
    );
    expect(reversed.status).toBe('POSTED');

    const auditList = await apiGet<{ items: Array<{ id: string; action: string }> }>(
      page,
      token,
      'org/audit?limit=50',
    );
    const actions = auditList.items.map((item) => item.action);
    expect(actions).toEqual(expect.arrayContaining(['ledger.entry.posted', 'ledger.entry.reversed']));

    const verdict = await apiGet<{
      ok: boolean;
      checked: number;
      brokenAtId: string | null;
      ledgerEvents: number;
      ledgerMissing: string[];
    }>(page, token, 'org/audit/verify');
    expect(verdict.ok).toBe(true);
    expect(verdict.brokenAtId).toBeNull();
    expect(verdict.ledgerMissing).toEqual([]);
    expect(verdict.checked).toBeGreaterThanOrEqual(2);
    expect(verdict.ledgerEvents).toBeGreaterThanOrEqual(2);
  });
});
