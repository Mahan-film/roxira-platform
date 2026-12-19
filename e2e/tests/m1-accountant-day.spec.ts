import { test, expect, findSessionFile, SESSION_STORAGE_KEY } from '../app/fixtures';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import type { Locator, Page } from '@playwright/test';
import {
  allDayLines,
  balancesFromVouchers,
  BALANCE_SHEET,
  CHEQUE,
  CUSTOMER,
  DAY_ITEM,
  EXPECTED_BALANCES,
  EXPECTED_ELECTRONIC_BOOKS_SCOPES,
  EXPECTED_PARTY_SUBLEDGER,
  EXPECTED_YEAR_END_CLOSING,
  FISCAL_YEAR_1405,
  FISCAL_YEAR_1406,
  INCOME_STATEMENT,
  KEYBOARD_VOUCHER_DATE,
  KEYBOARD_VOUCHER_JALALI,
  KEYBOARD_VOUCHER_JALALI_SHOWN,
  KEYBOARD_VOUCHERS,
  OPENING_VOUCHER,
  PURCHASE_INVOICE,
  PURCHASE_VOUCHER,
  RECEIPT_VOUCHER,
  SALES_INVOICE,
  SALES_VOUCHER,
  SUPPLIER,
  TRIAL_BALANCE,
  trialBalanceTotals,
  type Voucher,
  type VoucherLine,
} from './m1/accountant-day-expected';
import { rials } from './m1/import-ui';

/**
 * Accountant Day go-live gate (T91 + T99, issues #784, #793): sign up a fresh tenant, apply the Iran chart
 * template, enter opening balances, enter five vouchers through the voucher grid with the keyboard, create
 * and issue a sales invoice and record a purchase invoice through the invoicing module alongside a receipt and
 * a received cheque, verify party sub-ledgers and the trial balance + statements against hand-computed figures,
 * close the fiscal year and prove that reopening is refused.
 *
 * Needs the local stack of the M1 gate (see docs/testing/M1_GATE.md). The steps share one tenant and run in order.
 */

// -----------------------------------------------------------------------------
// Offline self-check: no server, no browser.
// -----------------------------------------------------------------------------

test.describe('Accountant day · figures self-check', () => {
  test('every voucher is balanced', () => {
    const vouchers: Voucher[] = [OPENING_VOUCHER, SALES_VOUCHER, RECEIPT_VOUCHER, PURCHASE_VOUCHER];
    for (const v of vouchers) {
      const debit = v.lines.reduce((sum, l) => sum + l.debit, 0n);
      const credit = v.lines.reduce((sum, l) => sum + l.credit, 0n);
      expect(debit, v.entryNumber).toBe(credit);
    }
    for (const v of KEYBOARD_VOUCHERS) expect(v.debitCode).not.toBe(v.creditCode);
    expect(KEYBOARD_VOUCHERS).toHaveLength(5);
  });

  test('hand-written balances equal the sum of the voucher lines', () => {
    const derived = balancesFromVouchers();
    const nonZero = (record: Record<string, bigint>) =>
      Object.fromEntries(Object.entries(record).filter(([, value]) => value !== 0n));
    expect(nonZero(derived)).toEqual(nonZero({ ...EXPECTED_BALANCES }));
    expect(Object.keys(derived).sort()).toEqual(Object.keys(EXPECTED_BALANCES).sort());
  });

  test('hand-written trial balance, statements and balance sheet agree with the balances', () => {
    const { debit, credit } = trialBalanceTotals(EXPECTED_BALANCES);
    expect(debit).toBe(TRIAL_BALANCE.totalDebit);
    expect(credit).toBe(TRIAL_BALANCE.totalCredit);
    expect(debit).toBe(credit);

    expect(INCOME_STATEMENT.revenue - INCOME_STATEMENT.costOfSales).toBe(INCOME_STATEMENT.grossProfit);
    expect(INCOME_STATEMENT.grossProfit - INCOME_STATEMENT.operatingExpenses).toBe(INCOME_STATEMENT.netProfit);
    expect(-EXPECTED_BALANCES['4020']).toBe(INCOME_STATEMENT.revenue);
    expect(EXPECTED_BALANCES['5110']).toBe(INCOME_STATEMENT.costOfSales);
    expect(EXPECTED_BALANCES['5020'] + EXPECTED_BALANCES['5030'] + EXPECTED_BALANCES['5050']).toBe(
      INCOME_STATEMENT.operatingExpenses,
    );

    const assets = ['1010', '1011', '1012', '1020', '1030', '1045', '1110'].reduce(
      (sum, code) => sum + EXPECTED_BALANCES[code],
      0n,
    );
    expect(assets).toBe(BALANCE_SHEET.totalAssets);
    expect(-(EXPECTED_BALANCES['2010'] + EXPECTED_BALANCES['2020'])).toBe(BALANCE_SHEET.totalLiabilities);
    expect(-EXPECTED_BALANCES['3010'] + INCOME_STATEMENT.netProfit).toBe(BALANCE_SHEET.totalEquity);
    expect(BALANCE_SHEET.totalAssets).toBe(BALANCE_SHEET.totalLiabilities + BALANCE_SHEET.totalEquity);
  });

  test('invoicing figures and party sub-ledgers agree with the expected vouchers [T99]', () => {
    const openingInventory = OPENING_VOUCHER.lines.find((l) => l.code === '1030')!.debit;
    expect(DAY_ITEM.openingCost * BigInt(DAY_ITEM.openingQty)).toBe(openingInventory);

    expect(SALES_VOUCHER.lines.find((l) => l.code === '1020')!.debit).toBe(SALES_INVOICE.payable);
    expect(SALES_VOUCHER.lines.find((l) => l.code === '4020')!.credit).toBe(SALES_INVOICE.net);
    expect(SALES_VOUCHER.lines.find((l) => l.code === '2020')!.credit).toBe(SALES_INVOICE.vat);
    expect(SALES_VOUCHER.lines.find((l) => l.code === '5110')!.debit).toBe(SALES_INVOICE.cogs);
    expect(SALES_INVOICE.net + SALES_INVOICE.vat).toBe(SALES_INVOICE.payable);

    expect(PURCHASE_VOUCHER.lines.find((l) => l.code === '1030')!.debit).toBe(PURCHASE_INVOICE.net);
    expect(PURCHASE_VOUCHER.lines.find((l) => l.code === '1045')!.debit).toBe(PURCHASE_INVOICE.vat);
    expect(PURCHASE_VOUCHER.lines.find((l) => l.code === '2010')!.credit).toBe(PURCHASE_INVOICE.payable);
    expect(PURCHASE_INVOICE.net + PURCHASE_INVOICE.vat).toBe(PURCHASE_INVOICE.payable);

    const byParty = (accountCode: string, partyCode: string) =>
      allDayLines()
        .filter((l) => l.code === accountCode && l.partyCode === partyCode)
        .reduce(
          (acc, l) => ({ debit: acc.debit + l.debit, credit: acc.credit + l.credit }),
          { debit: 0n, credit: 0n },
        );

    const cust = byParty(EXPECTED_PARTY_SUBLEDGER.customer.accountCode, EXPECTED_PARTY_SUBLEDGER.customer.partyCode);
    expect(cust.debit).toBe(EXPECTED_PARTY_SUBLEDGER.customer.debit);
    expect(cust.credit).toBe(EXPECTED_PARTY_SUBLEDGER.customer.credit);
    expect(cust.debit - cust.credit).toBe(EXPECTED_PARTY_SUBLEDGER.customer.closing);

    const supp = byParty(EXPECTED_PARTY_SUBLEDGER.supplier.accountCode, EXPECTED_PARTY_SUBLEDGER.supplier.partyCode);
    expect(supp.debit).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.debit);
    expect(supp.credit).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.credit);
    expect(supp.debit - supp.credit).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.closing);
  });

  test('year-end closing and electronic books expected figures balance [T102]', () => {
    const sumDebit = (lines: readonly VoucherLine[]) => lines.reduce((acc, l) => acc + l.debit, 0n);
    const sumCredit = (lines: readonly VoucherLine[]) => lines.reduce((acc, l) => acc + l.credit, 0n);

    expect(sumDebit(EXPECTED_YEAR_END_CLOSING.summaryLines)).toBe(sumCredit(EXPECTED_YEAR_END_CLOSING.summaryLines));
    expect(sumDebit(EXPECTED_YEAR_END_CLOSING.retainedLines)).toBe(sumCredit(EXPECTED_YEAR_END_CLOSING.retainedLines));
    expect(sumDebit(EXPECTED_YEAR_END_CLOSING.closingLines)).toBe(sumCredit(EXPECTED_YEAR_END_CLOSING.closingLines));
    expect(sumDebit(EXPECTED_YEAR_END_CLOSING.nextYearOpeningLines)).toBe(
      sumCredit(EXPECTED_YEAR_END_CLOSING.nextYearOpeningLines),
    );

    const tempNet = EXPECTED_YEAR_END_CLOSING.summaryLines
      .filter((l) => l.code !== '3050')
      .reduce((acc, l) => acc + l.debit - l.credit, 0n);
    expect(tempNet).toBe(INCOME_STATEMENT.netProfit);

    for (const [scope, figures] of Object.entries(EXPECTED_ELECTRONIC_BOOKS_SCOPES)) {
      expect(figures.totalDebit, `scope ${scope} debit equals credit`).toBe(figures.totalCredit);
      expect(figures.totalDebit).toBeGreaterThan(0n);
    }
  });
});

// -----------------------------------------------------------------------------
// The day itself: serial, one fresh tenant, real API and UI.
// -----------------------------------------------------------------------------

function parseCsvRows(csvText: string): string[][] {
  const clean = csvText.replace(/^\uFEFF/, '').trim();
  const lines = clean.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line) => {
    const values: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === ',' && !inQuotes) {
        values.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    values.push(current.trim());
    return values;
  });
}

function parseRials(val: string): bigint {
  const trimmed = val.trim();
  if (!trimmed || trimmed === '0') return 0n;
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart] = unsigned.split('.');
  const total = BigInt(intPart || '0');
  return negative ? -total : total;
}

function parseMillionRialsToRials(val: string): bigint {
  const trimmed = val.trim();
  if (!trimmed || trimmed === '0') return 0n;
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const intVal = BigInt(intPart || '0');
  const fracVal = BigInt(fracPart.padEnd(6, '0').slice(0, 6));
  const total = intVal * 1_000_000n + fracVal;
  return negative ? -total : total;
}

type Money = number | string;

interface StoredSession {
  accessToken: string;
  tokenType: string;
  user: unknown;
  expiresAt: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
}

/** tenantId claim of a JWT access token (no signature check; the server did that). */
function tenantIdOfToken(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
    tenantId?: string;
  };
  return payload.tenantId ?? '';
}

test.describe('Accountant day · go-live gate on the local stack', () => {
  test.describe.configure({ mode: 'serial' });
  // The session file only boots the browser context; test 01 replaces it with the signed-up tenant.
  test.use({ sessionKind: 'accountant' });

  const state = {
    accessToken: '',
    tenantId: '',
    orgName: '',
    session: null as StoredSession | null,
    fiscalYearId: 0,
    nextFiscalYearId: 0,
    stockItemId: 0,
    salesInvoiceId: '',
    lockId: 0,
    chequeId: 0,
  };

  test.beforeEach(async ({ baseURL, context }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `the accountant day gate writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to the local sandbox)`,
    );
    // Runs after the fixture's own init script, so the signed-up tenant wins in every later test.
    if (state.session) {
      await context.addInitScript(
        ([key, value]) => {
          try {
            window.localStorage.setItem(key, value);
          } catch {
            /* storage unavailable on about:blank */
          }
        },
        [SESSION_STORAGE_KEY, JSON.stringify(state.session)] as const,
      );
    }
  });

  const headers = () => {
    expect(state.accessToken, 'test 01 signed up and stored the access token').toBeTruthy();
    return { Authorization: `Bearer ${state.accessToken}` };
  };

  async function postApi<T>(page: Page, route: string, body: unknown, expectedStatus: number): Promise<T> {
    const res = await page.request.post(`/api/backend/enterprise-hub/${route}`, { headers: headers(), data: body });
    const text = await res.text();
    expect(res.status(), `POST ${route}: ${text}`).toBe(expectedStatus);
    return JSON.parse(text) as T;
  }

  async function getApi<T>(page: Page, route: string): Promise<T> {
    const res = await page.request.get(`/api/backend/enterprise-hub/${route}`, { headers: headers() });
    const text = await res.text();
    expect(res.status(), `GET ${route}: ${text}`).toBe(200);
    return JSON.parse(text) as T;
  }

  async function putApi(page: Page, route: string, body: unknown, expectedStatus: number): Promise<void> {
    const res = await page.request.put(`/api/backend/enterprise-hub/${route}`, { headers: headers(), data: body });
    const text = await res.text();
    expect(res.status(), `PUT ${route}: ${text}`).toBe(expectedStatus);
  }

  async function patchApi<T>(page: Page, route: string, body: unknown, expectedStatus: number): Promise<T> {
    const res = await page.request.patch(`/api/backend/enterprise-hub/${route}`, { headers: headers(), data: body });
    const text = await res.text();
    expect(res.status(), `PATCH ${route}: ${text}`).toBe(expectedStatus);
    return JSON.parse(text) as T;
  }

  interface InvoiceRecord {
    id: string;
    status: string;
    totalAmount: Money;
    totalTax: Money;
    finalPayable: Money;
    journalEntryId: number | null;
    postingError: string | null;
  }

  async function waitForPostedInvoice(page: Page, invoiceId: string): Promise<InvoiceRecord> {
    let latest!: InvoiceRecord;
    await expect
      .poll(
        async () => {
          latest = await getApi<InvoiceRecord>(page, `invoicing/${invoiceId}`);
          expect(latest.postingError, `invoice ${invoiceId} posting error`).toBeNull();
          return latest.journalEntryId;
        },
        { message: `wait for BullMQ worker to post invoice ${invoiceId}`, timeout: 20_000, intervals: [250, 500, 1_000] },
      )
      .not.toBeNull();
    return latest;
  }

  async function expectVoucherLines(page: Page, journalEntryId: number, expectedLines: readonly VoucherLine[]) {
    const entry = await getApi<{
      status: string;
      lines: Array<{ accountCode: string; debit: Money; credit: Money; partyCode?: string | null }>;
    }>(page, `accounting/journal-entries/${journalEntryId}`);
    expect(entry.status).toBe('POSTED');
    const norm = (line: { code: string; debit: bigint; credit: bigint; partyCode?: string | null }) =>
      `${line.code}|${line.debit}|${line.credit}|${line.partyCode ?? ''}`;
    const actual = entry.lines
      .map((l) => norm({ code: l.accountCode, debit: rials(l.debit), credit: rials(l.credit), partyCode: l.partyCode }))
      .sort();
    const expected = expectedLines.map((l) => norm(l)).sort();
    expect(actual, `journal entry ${journalEntryId} lines`).toEqual(expected);
  }

  interface PartyLedgerReport {
    accountCode: string;
    partyCode: string | null;
    opening: Money;
    totalDebit: Money;
    totalCredit: Money;
    closing: Money;
  }

  const partyLedger = (page: Page, accountCode: string, partyCode: string) =>
    getApi<PartyLedgerReport>(
      page,
      `accounting/reports/ledger?accountCode=${encodeURIComponent(accountCode)}&partyCode=${encodeURIComponent(partyCode)}&fiscalYearId=${state.fiscalYearId}`,
    );

  const dec = (value: bigint) => `${value}.00`;

  async function postVoucher(page: Page, v: Voucher) {
    const created = await postApi<{ id: number; status: string; entryNumber: string }>(
      page,
      'accounting/journal-entries',
      {
        entryNumber: v.entryNumber,
        date: `${v.date}T12:00:00.000Z`,
        description: v.description,
        lines: v.lines.map((l) => ({
          accountCode: l.code,
          debit: dec(l.debit),
          credit: dec(l.credit),
          ...(l.partyCode ? { partyCode: l.partyCode } : {}),
        })),
      },
      201,
    );
    expect(created.id).toBeTruthy();
    expect(created.entryNumber).toBe(v.entryNumber);
    expect(created.status).toBe('POSTED');
    return created;
  }

  interface TrialBalance {
    balanced: boolean | null;
    rows: Array<{ code: string; openingDebit: Money; openingCredit: Money; endingDebit: Money; endingCredit: Money }>;
    totals: { endingDebit: Money; endingCredit: Money };
  }
  const trialBalance = (page: Page) =>
    getApi<TrialBalance>(page, `accounting/reports/trial-balance?columns=6&fiscalYearId=${state.fiscalYearId}`);

  test('01 sign up a fresh tenant: the access token comes from the sign-up [T91]', async ({ page, context }, testInfo) => {
    const bootFile = findSessionFile('accountant', testInfo.project.name);
    expect(bootFile, 'a boot session file for the browser context').toBeTruthy();
    const bootSession = JSON.parse(fs.readFileSync(bootFile!, 'utf8')) as { accessToken: string };

    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const orgName = `شرکت روز حسابدار ${suffix}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const res = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `accountant_${suffix}@example.com`,
        username: `acc_${suffix}`,
        password,
        displayName: 'Accountant Day',
        organizationName: orgName,
        acceptTerms: true,
      },
    });
    state.orgName = orgName;
    const text = await res.text();
    expect(res.status(), `POST auth/signup must return 201: ${text.replace(password, '***')}`).toBe(201);
    const body = JSON.parse(text) as {
      mfaRequired?: boolean;
      accessToken?: string;
      tokenType?: string;
      expiresIn?: number;
      refreshToken?: string;
      refreshExpiresIn?: number;
      user?: unknown;
    };
    expect(body.mfaRequired, 'a new account has no MFA challenge').toBeUndefined();
    expect(body.accessToken, 'sign-up returned an access token').toBeTruthy();

    state.accessToken = body.accessToken!;
    state.tenantId = tenantIdOfToken(state.accessToken);
    expect(state.tenantId, 'the sign-up created an organisation (tenantId claim)').toBeTruthy();
    expect(state.tenantId, 'a tenant of its own, not the boot session tenant').not.toBe(
      tenantIdOfToken(bootSession.accessToken),
    );

    const now = Date.now();
    state.session = {
      accessToken: state.accessToken,
      tokenType: body.tokenType ?? 'Bearer',
      user: body.user,
      expiresAt: now + (body.expiresIn ?? 900) * 1000,
      ...(body.refreshToken
        ? { refreshToken: body.refreshToken, refreshExpiresAt: now + (body.refreshExpiresIn ?? 0) * 1000 }
        : {}),
    };
    await context.addInitScript(
      ([key, value]) => {
        try {
          window.localStorage.setItem(key, value);
        } catch {
          /* storage unavailable on about:blank */
        }
      },
      [SESSION_STORAGE_KEY, JSON.stringify(state.session)] as const,
    );

    await page.goto('/app/accounting');
    await expect(page.getByRole('navigation', { name: /منوی نرم.?افزار/ })).toBeVisible();
    const stored = await page.evaluate((k) => window.localStorage.getItem(k), SESSION_STORAGE_KEY);
    expect((JSON.parse(stored!) as { accessToken: string }).accessToken, 'the browser runs as the new tenant').toBe(
      state.accessToken,
    );
  });

  // ---------------------------------------------------------------------------
  // [#1473 S1] Sign-up chart, built-in role matrix and cross-tenant refusal.
  // These steps use their own company (signed up below), so the shared tenant's chart stays empty until
  // step 02 applies the template. The shared tenant's token only plays "tenant B" in the refusal step.
  // ---------------------------------------------------------------------------

  interface S1Account {
    code: string;
    level?: string | null;
    parentCode?: string | null;
  }

  const s1 = {
    ownerToken: '',
    tenantId: '',
    accounts: [] as S1Account[],
    viewerToken: '',
    viewerUsername: '',
    accountantToken: '',
    voucherId: 0,
    voucherNumber: '',
  };

  /** Request with an explicit bearer token (the shared helpers always use the shared tenant's token). */
  async function s1Request(
    page: Page,
    method: 'GET' | 'POST',
    route: string,
    token: string | null,
    data?: unknown,
  ): Promise<{ status: number; text: string; json: () => unknown }> {
    const res = await page.request.fetch(`/api/backend/${route}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(data === undefined ? {} : { data }),
    });
    const text = await res.text();
    return { status: res.status(), text, json: () => JSON.parse(text) as unknown };
  }

  const s1Password = () => `${crypto.randomBytes(12).toString('base64url')}-Aa1`;

  /** A balanced two-line voucher on accounts that both the lazy default seed and the template have. */
  const s1VoucherBody = (entryNumber: string) => ({
    entryNumber,
    date: new Date().toISOString(),
    description: '[#1473 S1] role matrix',
    lines: [
      { accountCode: '1010', debit: '1000000.00', credit: '0.00' },
      { accountCode: '3010', debit: '0.00', credit: '1000000.00' },
    ],
  });

  test('01b [#1473 S1] sign up a second fresh company over HTTP, the way the sign-up page does', async ({ page }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = s1Password();
    // Same body as password-auth-panel.tsx sends in sign-up mode (email, password, organizationName).
    const signup = await s1Request(page, 'POST', 'auth/signup', null, {
      email: `s1_${suffix}@example.com`,
      username: `s1_${suffix}`,
      password,
      displayName: 'S1 Owner',
      organizationName: `شرکت اس‌یک ${suffix}`,
      acceptTerms: true,
    });
    expect(signup.status, `POST auth/signup must return 201: ${signup.text.replace(password, '***').slice(0, 300)}`).toBe(
      201,
    );
    const body = signup.json() as { accessToken?: string; mfaRequired?: boolean };
    expect(body.mfaRequired).toBeUndefined();
    expect(body.accessToken, 'sign-up returned an access token').toBeTruthy();
    s1.ownerToken = body.accessToken!;
    s1.tenantId = tenantIdOfToken(s1.ownerToken);
    expect(s1.tenantId, 'the sign-up created an organisation').toBeTruthy();
    expect(s1.tenantId, 'not the shared tenant of this gate').not.toBe(state.tenantId);

    // No template is applied here: this is exactly what a new company sees.
    const list = await s1Request(page, 'GET', 'enterprise-hub/accounting/accounts', s1.ownerToken);
    expect(list.status, `GET accounting/accounts: ${list.text.slice(0, 300)}`).toBe(200);
    s1.accounts = list.json() as S1Account[];
    expect(Array.isArray(s1.accounts)).toBe(true);
  });

  test('01c [#1473 S1] a new company has the 4-level default chart without applying a template', async () => {
    // Sign-up seeds the default chart (#1614): no template apply is needed before this step.
    const byLevel = (level: string) => s1.accounts.filter((a) => a.level === level);
    const parentOf = (code: string) => s1.accounts.find((a) => a.code === code)?.parentCode;
    const levelOf = (code: string) => s1.accounts.find((a) => a.code === code)?.level;

    // Counts of the iran-trading template (the one the M1 figures rely on: 1030, 4020, 5110).
    expect(
      {
        GROUP: byLevel('GROUP').length,
        KOL: byLevel('KOL').length,
        MOEIN: byLevel('MOEIN').length,
        TAFSILI: byLevel('TAFSILI').length,
      },
      'accounts per level of the default chart',
    ).toEqual({ GROUP: 6, KOL: 12, MOEIN: 65, TAFSILI: 2 });

    // Parent chains: moein -> kol -> group, and tafsili -> moein -> kol -> group.
    expect([levelOf('1020'), parentOf('1020')], 'receivables is a moein under kol 10').toEqual(['MOEIN', '10']);
    expect([levelOf('10'), parentOf('10')], 'current assets is a kol under group 1').toEqual(['KOL', '1']);
    expect([levelOf('1'), parentOf('1')], 'assets is a group without parent').toEqual(['GROUP', null]);
    expect([levelOf('2010'), parentOf('2010')]).toEqual(['MOEIN', '20']);
    expect([levelOf('101101'), parentOf('101101')], 'central cash box is a tafsili under cash moein 1011').toEqual([
      'TAFSILI',
      '1011',
    ]);
    expect([levelOf('1011'), parentOf('1011')]).toEqual(['MOEIN', '10']);
    for (const code of ['1030', '4020', '5110']) {
      expect(levelOf(code), `account ${code} used by the M1 figures`).toBe('MOEIN');
    }
  });

  test('01d [#1473 S1] role matrix: built-in roles exist; a read-only user is refused posting, an accountant is not', async ({
    page,
  }) => {
    // The built-in roles and their permissions, as the owner sees them (org/roles lists SYSTEM_ROLES).
    const rolesRes = await s1Request(page, 'GET', 'org/roles', s1.ownerToken);
    expect(rolesRes.status, `GET org/roles: ${rolesRes.text.slice(0, 300)}`).toBe(200);
    const roles = (rolesRes.json() as { system: Array<{ key: string; deprecated: boolean; permissions: string[] }> })
      .system;
    const role = (key: string) => {
      const found = roles.find((r) => r.key === key);
      expect(found, `built-in role ${key} exists`).toBeTruthy();
      return found!;
    };
    expect(roles.map((r) => r.key).sort()).toEqual(
      [
        'accountant',
        'admin',
        'cheque_reviewer',
        'hr',
        'legacy_member',
        'owner',
        'partner_advisor',
        'read_only',
        'sales',
      ].sort(),
    );
    expect(role('legacy_member').deprecated, 'legacy_member is kept for migrated staff only').toBe(true);
    expect(role('owner').permissions).toEqual(expect.arrayContaining(['accounting:post', 'members:admin', 'security:admin']));
    expect(role('admin').permissions).toContain('members:admin');
    expect(role('admin').permissions, 'admin cannot hand out security administration').not.toContain('security:admin');
    expect(role('accountant').permissions).toEqual(expect.arrayContaining(['accounting:read', 'accounting:post']));
    expect(role('accountant').permissions).not.toContain('members:admin');
    expect(role('read_only').permissions).toContain('accounting:read');
    for (const forbidden of ['accounting:create', 'accounting:post', 'members:admin']) {
      expect(role('read_only').permissions, `read_only has no ${forbidden}`).not.toContain(forbidden);
    }
    expect(role('sales').permissions).not.toContain('accounting:read');

    // Two staff accounts created through the real member API, each signs in with its own password.
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    async function createStaff(roleKey: string, tag: string): Promise<string> {
      const username = `s1${tag}_${suffix}`;
      const password = s1Password();
      const created = await s1Request(page, 'POST', 'org/members', s1.ownerToken, {
        username,
        password,
        displayName: `S1 ${roleKey}`,
        roleKey,
      });
      expect(created.status, `POST org/members (${roleKey}): ${created.text.replace(password, '***').slice(0, 300)}`).toBe(
        201,
      );
      const login = await s1Request(page, 'POST', 'auth/login', null, { identifier: username, password });
      expect(login.status, `POST auth/login (${roleKey}): ${login.text.replace(password, '***').slice(0, 300)}`).toBe(200);
      const session = login.json() as { accessToken?: string; mfaRequired?: boolean };
      expect(session.mfaRequired).toBeUndefined();
      expect(session.accessToken, `${roleKey} signed in`).toBeTruthy();
      expect(tenantIdOfToken(session.accessToken!), `${roleKey} works inside the owner's company`).toBe(s1.tenantId);
      if (roleKey === 'read_only') s1.viewerUsername = username;
      return session.accessToken!;
    }
    s1.viewerToken = await createStaff('read_only', 'v');
    s1.accountantToken = await createStaff('accountant', 'a');

    const me = await s1Request(page, 'GET', 'org/me', s1.viewerToken);
    expect(me.status).toBe(200);
    expect((me.json() as { organization: { roleKey: string } }).organization.roleKey).toBe('read_only');

    // The read-only user can read but not post: same route, same body.
    const read = await s1Request(page, 'GET', 'enterprise-hub/accounting/accounts', s1.viewerToken);
    expect(read.status, `read_only reads the chart: ${read.text.slice(0, 200)}`).toBe(200);
    const stamp = `S1-${suffix}`;
    const refused = await s1Request(
      page,
      'POST',
      'enterprise-hub/accounting/journal-entries',
      s1.viewerToken,
      s1VoucherBody(`${stamp}-V`),
    );
    expect(refused.status, `read_only must not post a voucher: ${refused.text.slice(0, 300)}`).toBe(403);

    // The accountant and the owner post the same voucher shape and get 201.
    const byAccountant = await s1Request(
      page,
      'POST',
      'enterprise-hub/accounting/journal-entries',
      s1.accountantToken,
      s1VoucherBody(`${stamp}-A`),
    );
    expect(byAccountant.status, `accountant posts a voucher: ${byAccountant.text.slice(0, 300)}`).toBe(201);
    s1.voucherNumber = `${stamp}-O`;
    const byOwner = await s1Request(
      page,
      'POST',
      'enterprise-hub/accounting/journal-entries',
      s1.ownerToken,
      s1VoucherBody(s1.voucherNumber),
    );
    expect(byOwner.status, `owner posts a voucher: ${byOwner.text.slice(0, 300)}`).toBe(201);
    s1.voucherId = (byOwner.json() as { id: number }).id;
    expect(s1.voucherId).toBeGreaterThan(0);
  });

  test('01e [#1473 S1] cross-tenant refusal: another company cannot read this company\'s voucher', async ({ page }) => {
    expect(s1.voucherId, 'step 01d posted a voucher in the second company').toBeGreaterThan(0);
    const route = `enterprise-hub/accounting/journal-entries/${s1.voucherId}`;

    // Control: the owner of the company that holds the voucher can read it.
    const own = await s1Request(page, 'GET', route, s1.ownerToken);
    expect(own.status, `owner reads own voucher: ${own.text.slice(0, 200)}`).toBe(200);
    expect((own.json() as { entryNumber: string }).entryNumber).toBe(s1.voucherNumber);

    // The shared tenant of this gate is "tenant B": 403 or 404, and never the voucher.
    const other = await s1Request(page, 'GET', route, state.accessToken);
    expect([403, 404], `tenant B reading tenant A's voucher: ${other.status} ${other.text.slice(0, 200)}`).toContain(
      other.status,
    );
    expect(other.text, 'the refusal does not leak the voucher').not.toContain(s1.voucherNumber);

    const search = await s1Request(
      page,
      'GET',
      `enterprise-hub/accounting/journal-entries?entryNumber=${encodeURIComponent(s1.voucherNumber)}`,
      state.accessToken,
    );
    expect(search.status).toBe(200);
    expect(search.text, "tenant B's voucher list does not contain tenant A's voucher").not.toContain(s1.voucherNumber);

    // Members of tenant A are not visible to tenant B either.
    const members = await s1Request(page, 'GET', 'org/members', state.accessToken);
    expect(members.status).toBe(200);
    expect(members.text).not.toContain(s1.viewerUsername);
  });

  test('02 chart from template: apply the iran-trading chart and open fiscal year 1405 [T91]', async ({ page }) => {
    // POST accounting/chart-templates/:key/apply answers 200 (not 201) and is additive. Sign-up already seeds
    // the default chart (#1614), so this apply is a no-op there; the chart afterwards must be the 4-level template.
    const applied = await postApi<{ added: number; classified: number }>(
      page,
      'accounting/chart-templates/iran-trading/apply',
      {},
      200,
    );
    expect(applied.added, 'accounts added by the template (0 when sign-up seeded it)').toBeGreaterThanOrEqual(0);

    const accounts = await getApi<Array<{ code: string; level: string | null; parentCode: string | null }>>(
      page,
      'accounting/accounts',
    );
    const byCode = new Map(accounts.map((a) => [a.code, a]));
    for (const code of Object.keys(EXPECTED_BALANCES)) {
      expect(byCode.has(code), `account ${code} is in the chart`).toBe(true);
    }
    const levelCounts: Record<string, number> = {};
    for (const a of accounts) {
      levelCounts[a.level ?? 'NONE'] = (levelCounts[a.level ?? 'NONE'] ?? 0) + 1;
    }
    expect(levelCounts, 'the 4-level template chart').toMatchObject({ GROUP: 6, KOL: 12, MOEIN: 65, TAFSILI: 2 });
    for (const [code, level, parent] of [
      ['1011', 'MOEIN', '10'],
      ['1045', 'MOEIN', '10'],
      ['3010', 'MOEIN', '30'],
      ['5110', 'MOEIN', '51'],
    ] as const) {
      expect(byCode.get(code), `account ${code}`).toMatchObject({ level, parentCode: parent });
    }

    const fy = await postApi<{ id: number; status: string }>(page, 'accounting/fiscal-years', { ...FISCAL_YEAR_1405 }, 201);
    expect(fy.id).toBeGreaterThan(0);
    expect(fy.status).toBe('OPEN');
    state.fiscalYearId = fy.id;
  });

  test('03 opening balances: post the opening voucher and verify the ledger [T91]', async ({ page }) => {
    // T226: inventory control account 1030 is system-posted only outside an open adjustment period.
    await postApi(page, `accounting/fiscal-years/${state.fiscalYearId}/adjustment-period`, { open: true }, 200);
    await postVoucher(page, OPENING_VOUCHER);
    await postApi(page, `accounting/fiscal-years/${state.fiscalYearId}/adjustment-period`, { open: false }, 200);

    // Once the adjustment period is closed, a manual journal touching 1030 must be refused (422).
    const blocked = await page.request.post('/api/backend/enterprise-hub/accounting/journal-entries', {
      headers: headers(),
      data: {
        entryNumber: 'CTRL-BLOCK-1030',
        date: `${OPENING_VOUCHER.date}T12:00:00.000Z`,
        description: 'تلاش ثبت دستی روی موجودی کالا',
        lines: [
          { accountCode: '1030', debit: '1000.00', credit: '0.00' },
          { accountCode: '3010', debit: '0.00', credit: '1000.00' },
        ],
      },
    });
    expect(blocked.status()).toBe(422);

    const tb = await trialBalance(page);
    expect(tb.balanced).toBe(true);
    const byCode = new Map(tb.rows.map((r) => [r.code, rials(r.endingDebit) - rials(r.endingCredit)]));
    expect(byCode.get('1011')).toBe(200_000_000n);
    expect(byCode.get('1012')).toBe(500_000_000n);
    expect(byCode.get('1030')).toBe(300_000_000n);
    expect(byCode.get('3010')).toBe(-1_000_000_000n);
    expect(rials(tb.totals.endingDebit)).toBe(1_000_000_000n);
    expect(rials(tb.totals.endingCredit)).toBe(1_000_000_000n);
  });

  test('04 five vouchers entered by keyboard in the voucher grid [T91]', async ({ page }) => {
    await page.goto('/app/accounting/vouchers');

    const newVoucher = page.getByRole('button', { name: /سند جدید/ }).first();
    const form: Locator = page.locator('form').filter({ has: page.getByPlaceholder('JV-1405-000001') });
    const searchModal = page
      .locator('div.fixed.inset-0')
      .filter({ has: page.getByRole('heading', { name: /جستجوی حساب/ }) });

    /** Focus the account cell of a row, press F2, type the code, move to its exact row with the arrows, Enter. */
    async function pickAccountByKeyboard(row: number, code: string) {
      const accountCell = page.locator(`#voucher-cell-${row}-0`);
      await expect(accountCell).toBeVisible();
      await accountCell.focus();
      await expect(accountCell).toBeFocused();
      await page.keyboard.press('F2');
      await expect(searchModal).toBeVisible();
      const searchInput = searchModal.getByPlaceholder(/کد یا نام حساب/);
      await expect(searchInput).toBeFocused();
      await page.keyboard.type(code);
      const items = searchModal.locator('li');
      await expect
        .poll(async () => (await items.evaluateAll((els) => els.map((e) => e.querySelector('span')?.textContent?.trim() ?? ''))).includes(code), {
          message: `account ${code} is offered by the F2 search`,
        })
        .toBe(true);
      const codes = await items.evaluateAll((els) => els.map((e) => e.querySelector('span')?.textContent?.trim() ?? ''));
      const index = codes.indexOf(code);
      for (let i = 0; i < index; i++) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect(searchModal).toBeHidden();
      // The form moves the focus to the debit cell of the same row.
      await expect(page.locator(`#voucher-cell-${row}-1`)).toBeFocused();
    }

    for (const v of KEYBOARD_VOUCHERS) {
      await expect(newVoucher).toBeVisible();
      await newVoucher.click();
      await expect(form).toBeVisible();
      await expect(form.getByText('کلیدهای حسابدار')).toBeVisible();

      await form.getByPlaceholder('JV-1405-000001').fill(v.entryNumber);
      const dateInput = form.getByPlaceholder('۱۴۰۵/۰۸/۱۴');
      await dateInput.fill(KEYBOARD_VOUCHER_JALALI);
      await expect(dateInput).toHaveValue(KEYBOARD_VOUCHER_JALALI_SHOWN);
      await form.getByPlaceholder('فروش نقدی خدمات مشاوره').fill(v.description);

      // Row 0: debit side. F2 account search, Enter to the amount, type it, Enter skips the credit cell.
      await pickAccountByKeyboard(0, v.debitCode);
      await page.keyboard.type(String(v.amount));
      await page.keyboard.press('Enter');
      await expect(page.locator('#voucher-cell-0-3')).toBeFocused();
      // Enter on the line description moves to the account cell of the next row.
      await page.keyboard.press('Enter');
      await expect(page.locator('#voucher-cell-1-0')).toBeFocused();

      // Row 1: credit side. Enter on the empty debit cell goes to the credit cell.
      await pickAccountByKeyboard(1, v.creditCode);
      await page.keyboard.press('Enter');
      await expect(page.locator('#voucher-cell-1-2')).toBeFocused();
      await page.keyboard.type(String(v.amount));
      await page.keyboard.press('Enter');
      await expect(page.locator('#voucher-cell-1-3')).toBeFocused();

      // Insert opens a new (empty, ignored on save) line and focuses its account cell.
      await page.keyboard.press('Insert');
      await expect(page.locator('#voucher-cell-2-0')).toBeVisible();
      await expect(page.locator('#voucher-cell-2-0')).toBeFocused();
      // The balance badge is in the card header, outside the form element.
      await expect(page.getByText('سند تراز است', { exact: true })).toBeVisible();

      // Ctrl+S saves; the form closes on success and stays (with an error alert) on a refusal.
      await page.keyboard.press('Control+s');
      await expect(form, `voucher ${v.entryNumber} saved and the form closed`).toBeHidden();
    }

    // The five vouchers are in the ledger exactly as typed.
    for (const v of KEYBOARD_VOUCHERS) {
      const list = await getApi<{
        data: Array<{
          entryNumber: string;
          status: string;
          date: string;
          lines: Array<{ accountCode: string; debit: Money; credit: Money }>;
        }>;
      }>(page, `accounting/journal-entries?entryNumber=${v.entryNumber}`);
      const saved = list.data.find((e) => e.entryNumber === v.entryNumber);
      expect(saved, `voucher ${v.entryNumber} exists`).toBeDefined();
      expect(saved!.status).toBe('POSTED');
      expect(saved!.date.slice(0, 10)).toBe(KEYBOARD_VOUCHER_DATE);
      const lines = saved!.lines.map((l) => ({ code: l.accountCode, debit: rials(l.debit), credit: rials(l.credit) }));
      expect(lines).toHaveLength(2);
      expect(lines).toContainEqual({ code: v.debitCode, debit: v.amount, credit: 0n });
      expect(lines).toContainEqual({ code: v.creditCode, debit: 0n, credit: v.amount });
    }
  });

  test('05 sales invoice: customer, stock setup, draft and issue invoice via invoicing module [T99]', async ({ page }) => {
    // Goods sales go to 4020 in `iran-trading` instead of service revenue 4010.
    await putApi(page, 'posting-rules/invoice.sale.issue/roles/revenue', { accountCode: '4020' }, 204);

    // Seed the FIFO layer matching opening inventory (60 x 5M = 300M); inventory inbound does not post GL entries.
    const item = await postApi<{ id: number }>(
      page,
      'inventory/items',
      { sku: DAY_ITEM.sku, barcode: DAY_ITEM.barcode, name: DAY_ITEM.name },
      201,
    );
    state.stockItemId = item.id;
    await postApi(
      page,
      'inventory/movements/inbound',
      {
        sku: DAY_ITEM.sku,
        quantity: DAY_ITEM.openingQty,
        unitPurchaseCost: Number(DAY_ITEM.openingCost),
        reference: 'موجودی اول دوره روز حسابدار',
      },
      201,
    );

    await postApi(page, 'parties', { code: CUSTOMER.code, name: CUSTOMER.name, role: 'customer' }, 201);

    const draft = await postApi<InvoiceRecord>(
      page,
      'invoicing',
      {
        direction: 'SALE',
        einvoiceType: 1,
        sellerInfo: { name: state.orgName },
        buyerInfo: { name: CUSTOMER.name, nationalId: CUSTOMER.nationalId, partyCode: CUSTOMER.code },
        items: [
          {
            itemId: state.stockItemId,
            sku: DAY_ITEM.sku,
            quantity: DAY_ITEM.saleQty,
            unitPrice: Number(DAY_ITEM.saleUnitPrice),
            vatRate: DAY_ITEM.vatRate,
          },
        ],
        status: 'DRAFT',
      },
      201,
    );
    expect(draft.status).toBe('DRAFT');
    expect(draft.journalEntryId).toBeNull();
    state.salesInvoiceId = draft.id;
    expect(rials(draft.totalAmount)).toBe(SALES_INVOICE.net);
    expect(rials(draft.totalTax)).toBe(SALES_INVOICE.vat);
    expect(rials(draft.finalPayable)).toBe(SALES_INVOICE.payable);

    const patched = await patchApi<InvoiceRecord>(page, `invoicing/${draft.id}`, { status: 'ISSUED' }, 200);
    expect(patched.status).toBe('ISSUED');

    const posted = await waitForPostedInvoice(page, draft.id);
    await expectVoucherLines(page, posted.journalEntryId!, SALES_VOUCHER.lines);

    const custLedger = await partyLedger(page, '1020', CUSTOMER.code);
    expect(rials(custLedger.totalDebit)).toBe(SALES_INVOICE.payable);
    expect(rials(custLedger.totalCredit)).toBe(0n);
    expect(rials(custLedger.closing)).toBe(SALES_INVOICE.payable);
  });

  test('06 receipt: partial bank settlement of the receivable and party sub-ledger update [T91+T99]', async ({ page }) => {
    // T226: manual journal posting to AR control account 1020 is refused (422); receipts go via treasury.
    const manualBlocked = await page.request.post('/api/backend/enterprise-hub/accounting/journal-entries', {
      headers: headers(),
      data: {
        entryNumber: 'CTRL-BLOCK-1020',
        date: `${RECEIPT_VOUCHER.date}T12:00:00.000Z`,
        description: 'تلاش ثبت دستی روی حساب دریافتنی',
        lines: [
          { accountCode: '1012', debit: '1000.00', credit: '0.00' },
          { accountCode: '1020', debit: '0.00', credit: '1000.00', partyCode: CUSTOMER.code },
        ],
      },
    });
    expect(manualBlocked.status()).toBe(422);

    const accounts = await getApi<Array<{ id: number; code: string }>>(page, 'accounting/accounts');
    const bankLedger = accounts.find((a) => a.code === '1012');
    expect(bankLedger, 'bank ledger account 1012 exists').toBeDefined();

    const bank = await postApi<{ id: number }>(
      page,
      'banking/accounts',
      {
        name: 'بانک ملت مرکزی',
        accountNumber: '1234567890',
        ledgerAccountId: bankLedger!.id,
      },
      201,
    );

    await postApi(
      page,
      'treasury/documents',
      {
        kind: 'receipt',
        partyType: 'customer',
        partyCode: CUSTOMER.code,
        partyName: CUSTOMER.name,
        docDate: RECEIPT_VOUCHER.date,
        methods: [
          {
            method: 'bank_transfer',
            amount: dec(60_000_000n),
            bankAccountId: bank.id,
          },
        ],
        allocations: [
          {
            invoiceId: state.salesInvoiceId,
            amount: dec(60_000_000n),
          },
        ],
        description: RECEIPT_VOUCHER.description,
      },
      201,
    );

    const custLedger = await partyLedger(page, '1020', CUSTOMER.code);
    expect(rials(custLedger.totalDebit)).toBe(SALES_INVOICE.payable);
    expect(rials(custLedger.totalCredit)).toBe(60_000_000n);
    expect(rials(custLedger.closing)).toBe(50_000_000n);
  });

  test('07 purchase invoice: supplier, issued via invoicing module and supplier sub-ledger [T99]', async ({ page }) => {
    expect(state.stockItemId, 'step 05 created the stock item').toBeGreaterThan(0);
    await postApi(page, 'parties', { code: SUPPLIER.code, name: SUPPLIER.name, role: 'supplier' }, 201);

    const purchase = await postApi<InvoiceRecord>(
      page,
      'invoicing',
      {
        direction: 'PURCHASE',
        sellerInfo: { name: SUPPLIER.name, nationalId: SUPPLIER.nationalId, partyCode: SUPPLIER.code },
        buyerInfo: { name: state.orgName },
        items: [
          {
            itemId: state.stockItemId,
            sku: DAY_ITEM.sku,
            quantity: DAY_ITEM.purchaseQty,
            unitPrice: Number(DAY_ITEM.purchaseUnitCost),
            vatRate: DAY_ITEM.vatRate,
          },
        ],
        status: 'ISSUED',
      },
      201,
    );
    expect(purchase.status).toBe('ISSUED');
    expect(rials(purchase.totalAmount)).toBe(PURCHASE_INVOICE.net);
    expect(rials(purchase.totalTax)).toBe(PURCHASE_INVOICE.vat);
    expect(rials(purchase.finalPayable)).toBe(PURCHASE_INVOICE.payable);

    const posted = await waitForPostedInvoice(page, purchase.id);
    await expectVoucherLines(page, posted.journalEntryId!, PURCHASE_VOUCHER.lines);

    const suppLedger = await partyLedger(page, '2010', SUPPLIER.code);
    expect(rials(suppLedger.totalDebit)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.debit);
    expect(rials(suppLedger.totalCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.credit);
    expect(rials(suppLedger.closing)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.closing);
  });

  test('08 cheque received and cleared through the cheques module [T91]', async ({ page }) => {
    // Pin posting rule roles so this tenant routes cheque postings to the hand-written expected accounts:
    // cheques_receivable -> 1110, bank -> 1010 (as defined in accountant-day-expected.ts)
    await putApi(page, 'posting-rules/cheque.received.create/roles/cheques_receivable', { accountCode: '1110' }, 204);
    await putApi(page, 'posting-rules/cheque.received.clear_direct/roles/cheques_receivable', { accountCode: '1110' }, 204);
    await putApi(page, 'posting-rules/cheque.received.clear_direct/roles/bank', { accountCode: '1010' }, 204);

    const created = await postApi<{ id: number; status: string }>(
      page,
      'cheques',
      {
        direction: 'received',
        chequeNumber: CHEQUE.chequeNumber,
        bankName: CHEQUE.bankName,
        amount: dec(CHEQUE.amount),
        issueDate: CHEQUE.issueDate,
        dueDate: CHEQUE.dueDate,
        partyName: CUSTOMER.name,
        partyCode: CUSTOMER.code,
      },
      201,
    );
    expect(created.id).toBeGreaterThan(0);
    expect(created.status).toBe('registered');
    state.chequeId = created.id;

    // The cheque module posts its own vouchers (create: Dr 1110 / Cr 1020; clear: Dr 1010 / Cr 1110).
    const cleared = await postApi<{ status: string }>(
      page,
      `cheques/${state.chequeId}/transition`,
      { status: 'cleared', eventDate: CHEQUE.clearDate },
      200,
    );
    expect(cleared.status).toBe('cleared');

    const custLedger = await partyLedger(page, '1020', CUSTOMER.code);
    expect(rials(custLedger.totalDebit)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.debit);
    expect(rials(custLedger.totalCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.credit);
    expect(rials(custLedger.closing)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.closing);
  });

  test('09 trial balance and party sub-ledgers match hand-computed figures [T91+T99]', async ({ page }) => {
    const tb = await trialBalance(page);
    expect(tb.balanced, 'the trial balance reports balanced').toBe(true);
    expect(rials(tb.totals.endingDebit)).toBe(TRIAL_BALANCE.totalDebit);
    expect(rials(tb.totals.endingCredit)).toBe(TRIAL_BALANCE.totalCredit);

    const byCode = new Map(tb.rows.map((r) => [r.code, rials(r.endingDebit) - rials(r.endingCredit)]));
    for (const [code, expected] of Object.entries(EXPECTED_BALANCES)) {
      expect(byCode.has(code), `account ${code} is in the trial balance`).toBe(true);
      expect(byCode.get(code), `balance of account ${code} (debit positive)`).toBe(expected);
    }

    const subsidiary = await getApi<{
      rows: Array<{ code: string; periodDebit: Money; periodCredit: Money; endingDebit: Money; endingCredit: Money }>;
    }>(page, `accounting/reports/subsidiary?fiscalYearId=${state.fiscalYearId}`);
    const custSub = subsidiary.rows.find((r) => r.code === `1020/${CUSTOMER.code}`);
    expect(custSub, `subsidiary row 1020/${CUSTOMER.code}`).toBeDefined();
    expect(rials(custSub!.periodDebit)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.debit);
    expect(rials(custSub!.periodCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.credit);
    expect(rials(custSub!.endingDebit) - rials(custSub!.endingCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.customer.closing);

    const suppSub = subsidiary.rows.find((r) => r.code === `2010/${SUPPLIER.code}`);
    expect(suppSub, `subsidiary row 2010/${SUPPLIER.code}`).toBeDefined();
    expect(rials(suppSub!.periodDebit)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.debit);
    expect(rials(suppSub!.periodCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.credit);
    expect(rials(suppSub!.endingDebit) - rials(suppSub!.endingCredit)).toBe(EXPECTED_PARTY_SUBLEDGER.supplier.closing);
  });

  test('10 income statement and balance sheet match the hand-computed figures [T91]', async ({ page }) => {
    const pnl = await getApi<{
      revenue: { total: Money };
      costOfSales: { total: Money };
      grossProfit: Money;
      operatingExpenses: { total: Money };
      netProfit: Money;
    }>(page, `accounting/reports/income-statement?fiscalYearId=${state.fiscalYearId}`);
    expect(rials(pnl.revenue.total), 'revenue').toBe(INCOME_STATEMENT.revenue);
    expect(rials(pnl.costOfSales.total), 'cost of sales').toBe(INCOME_STATEMENT.costOfSales);
    expect(rials(pnl.grossProfit), 'gross profit').toBe(INCOME_STATEMENT.grossProfit);
    expect(rials(pnl.operatingExpenses.total), 'operating expenses').toBe(INCOME_STATEMENT.operatingExpenses);
    expect(rials(pnl.netProfit), 'net profit').toBe(INCOME_STATEMENT.netProfit);

    const bs = await getApi<{
      totalAssets: Money;
      totalLiabilities: Money;
      totalEquity: Money;
      checks: Array<{ key: string; ok: boolean }>;
    }>(page, `accounting/reports/balance-sheet?fiscalYearId=${state.fiscalYearId}`);
    expect(rials(bs.totalAssets), 'total assets').toBe(BALANCE_SHEET.totalAssets);
    expect(rials(bs.totalLiabilities), 'total liabilities').toBe(BALANCE_SHEET.totalLiabilities);
    expect(rials(bs.totalEquity), 'total equity').toBe(BALANCE_SHEET.totalEquity);
    expect(rials(bs.totalAssets)).toBe(rials(bs.totalLiabilities) + rials(bs.totalEquity));
    for (const check of bs.checks) expect(check.ok, `balance sheet check ${check.key}`).toBe(true);
  });

  // ---------------------------------------------------------------------------------------------
  // Steps 10a-10h (#1473 S7 vouchers and S8 fixed assets). They run on a SECOND, fresh tenant so the
  // hand-computed figures of the main tenant (steps 09-13) are never disturbed by extra postings.
  // ---------------------------------------------------------------------------------------------

  interface AltEntry {
    id: number;
    entryNumber: string;
    status: string;
    version: number;
    permanentNumber: string | null;
    permanentFiscalYearId: number | null;
    lines: Array<{ accountCode: string; debit: Money; credit: Money }>;
  }

  const alt = {
    accessToken: '',
    fiscalYearId: 0,
    /** Ledger balances (debit positive) after the first posted voucher, before the second one. */
    balancesAfterV1: {} as Record<string, bigint>,
    v2: null as AltEntry | null,
    assetIds: {} as Record<string, number>,
  };

  const ALT_DATE = '2026-06-02T12:00:00.000Z';
  const altHeaders = () => {
    expect(alt.accessToken, 'step 10a signed up the second tenant').toBeTruthy();
    return { Authorization: `Bearer ${alt.accessToken}` };
  };

  /** Raw call as the second tenant: returns status and parsed body without asserting. */
  async function altCall(page: Page, method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, data?: unknown) {
    const res = await page.request.fetch(`/api/backend/enterprise-hub/${route}`, {
      method,
      headers: altHeaders(),
      ...(data === undefined ? {} : { data }),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status(), text, body };
  }

  async function altApi<T>(
    page: Page,
    method: 'GET' | 'POST' | 'PUT',
    route: string,
    data: unknown,
    expectedStatus: number,
  ): Promise<T> {
    const reply = await altCall(page, method, route, data);
    expect(reply.status, `${method} ${route}: ${reply.text}`).toBe(expectedStatus);
    return reply.body as T;
  }

  /** Ending balance of every account of the second tenant (debit positive), zero balances left out. */
  async function altBalances(page: Page): Promise<Record<string, bigint>> {
    const tb = await altApi<TrialBalance>(
      page,
      'GET',
      `accounting/reports/trial-balance?columns=6&fiscalYearId=${alt.fiscalYearId}`,
      undefined,
      200,
    );
    const out: Record<string, bigint> = {};
    for (const row of tb.rows) {
      const net = rials(row.endingDebit) - rials(row.endingCredit);
      if (net !== 0n) out[row.code] = net;
    }
    expect(rials(tb.totals.endingDebit), 'trial balance debit equals credit').toBe(rials(tb.totals.endingCredit));
    return out;
  }

  const lineKeys = (lines: Array<{ accountCode: string; debit: Money; credit: Money }>) =>
    lines.map((l) => `${l.accountCode}|${rials(l.debit)}|${rials(l.credit)}`).sort();

  const pair = (debitCode: string, creditCode: string, amount: bigint) => [
    { accountCode: debitCode, debit: dec(amount), credit: '0.00' },
    { accountCode: creditCode, debit: '0.00', credit: dec(amount) },
  ];

  test('10a second tenant for the voucher and fixed-asset scenarios: sign up, chart, fiscal year 1405 [#1473 S7+S8]', async ({
    page,
  }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const res = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `accountant_b_${suffix}@example.com`,
        username: `accb_${suffix}`,
        password,
        displayName: 'Accountant Day B',
        organizationName: `شرکت دوم روز حسابدار ${suffix}`,
        acceptTerms: true,
      },
    });
    const text = await res.text();
    expect(res.status(), `POST auth/signup: ${text.replace(password, '***')}`).toBe(201);
    const body = JSON.parse(text) as { accessToken?: string };
    expect(body.accessToken, 'sign-up returned an access token').toBeTruthy();
    alt.accessToken = body.accessToken!;
    expect(tenantIdOfToken(alt.accessToken), 'a tenant of its own').not.toBe(state.tenantId);

    await altApi(page, 'POST', 'accounting/chart-templates/iran-trading/apply', {}, 200);
    const fy = await altApi<{ id: number; status: string }>(
      page,
      'POST',
      'accounting/fiscal-years',
      { ...FISCAL_YEAR_1405 },
      201,
    );
    expect(fy.status).toBe('OPEN');
    alt.fiscalYearId = fy.id;
  });

  test('10b voucher states: draft -> temporary -> posted, then a second post gets the next permanent number [#1473 S7]', async ({
    page,
  }) => {
    const amount1 = 5_000_000n;
    const amount2 = 7_000_000n;

    // DRAFT: no permanent number, and it is not in the ledger.
    const draft = await altApi<AltEntry>(
      page,
      'POST',
      'accounting/journal-entries',
      { entryNumber: 'S7-V1', date: ALT_DATE, description: 'S7 voucher 1', lines: pair('1011', '3010', amount1), status: 'DRAFT' },
      201,
    );
    expect(draft.status).toBe('DRAFT');
    expect(draft.permanentNumber, 'a draft has no permanent number').toBeNull();
    expect(await altBalances(page), 'a draft is not in the ledger').toEqual({});

    // TEMPORARY: still no permanent number, still not in the ledger.
    const temporary = await altApi<AltEntry>(
      page,
      'POST',
      `accounting/journal-entries/${draft.id}/status`,
      { status: 'TEMPORARY', expectedVersion: draft.version },
      200,
    );
    expect(temporary.status).toBe('TEMPORARY');
    expect(temporary.permanentNumber, 'a temporary voucher has no permanent number').toBeNull();
    expect(await altBalances(page), 'a temporary voucher is not in the ledger').toEqual({});

    // POSTED: gets the permanent number and moves the ledger exactly once.
    const posted = await altApi<AltEntry>(
      page,
      'POST',
      `accounting/journal-entries/${draft.id}/status`,
      { status: 'POSTED', expectedVersion: temporary.version },
      200,
    );
    expect(posted.status).toBe('POSTED');
    expect(posted.permanentNumber, 'posting assigns the permanent number').not.toBeNull();
    expect(posted.permanentFiscalYearId, 'numbered in fiscal year 1405').toBe(alt.fiscalYearId);
    expect(lineKeys(posted.lines)).toEqual(lineKeys(pair('1011', '3010', amount1)));
    alt.balancesAfterV1 = await altBalances(page);
    expect(alt.balancesAfterV1).toEqual({ '1011': amount1, '3010': -amount1 });

    // A posted voucher is immutable: editing it is refused with 409.
    const edit = await altCall(page, 'PUT', `accounting/journal-entries/${posted.id}`, {
      entryNumber: 'S7-V1',
      description: 'edit of a posted voucher',
      lines: pair('1011', '3010', 1_000n),
    });
    expect(edit.status, `PUT on a posted voucher is refused: ${edit.text}`).toBe(409);

    // Second voucher posted directly: permanent numbers are consecutive, no gap.
    const second = await altApi<AltEntry>(
      page,
      'POST',
      'accounting/journal-entries',
      { entryNumber: 'S7-V2', date: ALT_DATE, description: 'S7 voucher 2', lines: pair('1012', '3010', amount2) },
      201,
    );
    expect(second.status).toBe('POSTED');
    expect(BigInt(second.permanentNumber!), 'gapless permanent numbering').toBe(BigInt(posted.permanentNumber!) + 1n);
    expect(second.permanentFiscalYearId).toBe(alt.fiscalYearId);
    alt.v2 = second;
    expect(await altBalances(page)).toEqual({ '1011': amount1, '1012': amount2, '3010': -(amount1 + amount2) });
  });

  test('10c optimistic lock: a stale expectedVersion is refused with 409 [#1473 S7]', async ({ page }) => {
    const draft = await altApi<AltEntry>(
      page,
      'POST',
      'accounting/journal-entries',
      { entryNumber: 'S7-OL', date: ALT_DATE, description: 'S7 optimistic lock', lines: pair('5020', '1012', 1_000_000n), status: 'DRAFT' },
      201,
    );
    expect(draft.version).toBe(1);

    const first = await altApi<AltEntry>(
      page,
      'PUT',
      `accounting/journal-entries/${draft.id}`,
      { entryNumber: 'S7-OL', description: 'first edit', lines: pair('5020', '1012', 1_000_000n), expectedVersion: 1 },
      200,
    );
    expect(first.version, 'the first save bumps the version').toBe(2);

    const stalePut = await altCall(page, 'PUT', `accounting/journal-entries/${draft.id}`, {
      entryNumber: 'S7-OL',
      description: 'stale edit',
      lines: pair('5020', '1012', 1_000_000n),
      expectedVersion: 1,
    });
    expect(stalePut.status, `stale PUT: ${stalePut.text}`).toBe(409);

    const staleStatus = await altCall(page, 'POST', `accounting/journal-entries/${draft.id}/status`, {
      status: 'TEMPORARY',
      expectedVersion: 1,
    });
    expect(staleStatus.status, `stale status change: ${staleStatus.text}`).toBe(409);

    // The voucher kept the first edit and is still a draft.
    const current = await altApi<AltEntry>(page, 'GET', `accounting/journal-entries/${draft.id}`, undefined, 200);
    expect(current.status).toBe('DRAFT');
    expect(current.version).toBe(2);

    // Leave no draft behind (a year close refuses while a draft exists): delete it.
    const removed = await altCall(page, 'DELETE', `accounting/journal-entries/${draft.id}`);
    expect(removed.status, `DELETE of a draft voucher: ${removed.text}`).toBe(204);
  });

  test('10d reversal nets to zero: the ledger returns to its state before the reversed voucher [#1473 S7]', async ({ page }) => {
    expect(alt.v2, 'step 10b posted voucher 2').not.toBeNull();
    const v2 = alt.v2!;

    const reversal = await altApi<AltEntry>(
      page,
      'POST',
      `accounting/journal-entries/${v2.id}/reverse`,
      { date: '2026-06-03T12:00:00.000Z', reason: 'S7 reversal' },
      201,
    );
    expect(reversal.status).toBe('POSTED');
    // Every line of the reversal is the mirror of the original line.
    expect(lineKeys(reversal.lines)).toEqual(lineKeys(pair('3010', '1012', 7_000_000n)));
    expect(BigInt(reversal.permanentNumber!), 'the reversal takes the next permanent number').toBe(
      BigInt(v2.permanentNumber!) + 1n,
    );

    expect(await altBalances(page), 'ledger balance is back to the state before voucher 2').toEqual(alt.balancesAfterV1);

    const again = await altCall(page, 'POST', `accounting/journal-entries/${v2.id}/reverse`, {
      date: '2026-06-03T12:00:00.000Z',
    });
    expect(again.status, `a second reversal is refused: ${again.text}`).toBe(409);
  });

  test('10e recurring voucher template generates an entry and does not repeat on a second run [#1473 S7]', async ({ page }) => {
    const template = await altApi<{ id: number; nextRunDate: string; active: boolean }>(
      page,
      'POST',
      'accounting/recurring-vouchers',
      {
        name: 'S7 اجاره ماهانه',
        description: 'S7 recurring rent',
        lines: pair('5020', '1012', 2_000_000n),
        frequency: 'MONTHLY',
        nextRunDate: '2026-06-21',
      },
      201,
    );
    expect(template.active).toBe(true);

    const run = await altApi<{ created: number; reversed: number; skipped: unknown[] }>(
      page,
      'POST',
      'accounting/recurring-vouchers/run-due',
      { date: '2026-06-21' },
      200,
    );
    expect(run.created, 'one entry generated from the template').toBe(1);
    expect(run.skipped).toEqual([]);

    const entryNumber = `RV-${template.id}-2026-06-21`;
    const list = await altApi<{ data: AltEntry[] }>(
      page,
      'GET',
      `accounting/journal-entries?entryNumber=${encodeURIComponent(entryNumber)}`,
      undefined,
      200,
    );
    const generated = list.data.find((e) => e.entryNumber === entryNumber);
    expect(generated, `generated voucher ${entryNumber}`).toBeDefined();
    expect(lineKeys(generated!.lines)).toEqual(lineKeys(pair('5020', '1012', 2_000_000n)));
    // Default policy: a recurring voucher without auto-reverse is created as a draft; finalising it posts it.
    expect(generated!.status).toBe('DRAFT');
    const posted = await altApi<AltEntry>(
      page,
      'POST',
      `accounting/journal-entries/${generated!.id}/status`,
      { status: 'POSTED', expectedVersion: generated!.version },
      200,
    );
    expect(posted.status).toBe('POSTED');
    expect((await altBalances(page))['5020'], 'rent expense from the recurring voucher').toBe(2_000_000n);

    // Running again on the same day creates nothing: the template moved to the next month.
    const rerun = await altApi<{ created: number }>(
      page,
      'POST',
      'accounting/recurring-vouchers/run-due',
      { date: '2026-06-21' },
      200,
    );
    expect(rerun.created, 'the same due date is not generated twice').toBe(0);
    const after = await altApi<{ nextRunDate: string }>(
      page,
      'GET',
      `accounting/recurring-vouchers/${template.id}`,
      undefined,
      200,
    );
    expect(after.nextRunDate > '2026-06-21', `template advanced past 2026-06-21, now ${after.nextRunDate}`).toBe(true);
  });

  test('10e2 auto-reversing accruals: posts immediately on due date and reverses on first day of next Jalali month [#1473 S7]', async ({
    page,
  }) => {
    const balancesBefore = await altBalances(page);
    const accrualAmount = 3_000_000n;

    const template = await altApi<{ id: number; autoReverse: boolean; active: boolean }>(
      page,
      'POST',
      'accounting/recurring-vouchers',
      {
        name: 'S7 ذخیره تعهدی برگشت‌خودکار',
        description: 'S7 auto-reversing accrual',
        lines: pair('5020', '1012', accrualAmount),
        frequency: 'MONTHLY',
        nextRunDate: '2026-06-21',
        autoReverse: true,
      },
      201,
    );
    expect(template.active).toBe(true);
    expect(template.autoReverse).toBe(true);

    // Due on 1405-03-31 (2026-06-21): auto-reversing accruals post immediately without staying DRAFT.
    const runPost = await altApi<{ created: number; reversed: number; skipped: unknown[] }>(
      page,
      'POST',
      'accounting/recurring-vouchers/run-due',
      { date: '2026-06-21' },
      200,
    );
    expect(runPost).toEqual({ created: 1, reversed: 0, skipped: [] });

    const entryNumber = `RV-${template.id}-2026-06-21`;
    const postedList = await altApi<{ data: AltEntry[] }>(
      page,
      'GET',
      `accounting/journal-entries?entryNumber=${encodeURIComponent(entryNumber)}`,
      undefined,
      200,
    );
    const accrual = postedList.data.find((e) => e.entryNumber === entryNumber);
    expect(accrual, `auto-reversing accrual ${entryNumber}`).toBeDefined();
    expect(accrual!.status).toBe('POSTED');
    expect(accrual!.permanentNumber, 'auto-reversing accrual gets a permanent number').not.toBeNull();
    expect(lineKeys(accrual!.lines)).toEqual(lineKeys(pair('5020', '1012', accrualAmount)));

    const balancesMid = await altBalances(page);
    expect(balancesMid['5020'], '5020 increased by accrual').toBe((balancesBefore['5020'] ?? 0n) + accrualAmount);
    expect(balancesMid['1012'], '1012 decreased by accrual').toBe((balancesBefore['1012'] ?? 0n) - accrualAmount);

    // First day of next Jalali month (1405-04-01 = 2026-06-22): automatic reversal runs once and nets to zero.
    const runReverse = await altApi<{ created: number; reversed: number; skipped: unknown[] }>(
      page,
      'POST',
      'accounting/recurring-vouchers/run-due',
      { date: '2026-06-22' },
      200,
    );
    expect(runReverse).toEqual({ created: 0, reversed: 1, skipped: [] });
    expect(await altBalances(page), 'auto-reversal nets the accrual back to pre-accrual balances').toEqual(balancesBefore);

    // Idempotent: re-running run-due on the reversal date creates and reverses nothing.
    const rerunReverse = await altApi<{ created: number; reversed: number; skipped: unknown[] }>(
      page,
      'POST',
      'accounting/recurring-vouchers/run-due',
      { date: '2026-06-22' },
      200,
    );
    expect(rerunReverse).toEqual({ created: 0, reversed: 0, skipped: [] });

    // Deactivate template so subsequent steps are unaffected.
    const deactivated = await altApi<{ active: boolean }>(
      page,
      'PUT',
      `accounting/recurring-vouchers/${template.id}`,
      { active: false },
      200,
    );
    expect(deactivated.active).toBe(false);
  });

  test('10f fixed assets: register three assets and run monthly depreciation into the ledger [#1473 S8]', async ({ page }) => {
    const base = {
      category: 'FURNITURE',
      acquisitionDate: '2026-04-10', // 1405/01/21
      cost: '120000000.00',
      method: 'STRAIGHT_LINE',
      lifeMonths: 12,
      assetAccountCode: '1113',
      accumulatedAccountCode: '1120',
      expenseAccountCode: '5060',
    };
    for (const [code, name] of [
      ['FA-DAY-GAIN', 'دارایی فروش با سود'],
      ['FA-DAY-LOSS', 'دارایی فروش با زیان'],
      ['FA-DAY-KEEP', 'دارایی نگهداری‌شده'],
    ] as const) {
      const created = await altApi<{ id: number; code: string }>(
        page,
        'POST',
        'accounting/fixed-assets',
        { ...base, code, name },
        201,
      );
      expect(created.id).toBeGreaterThan(0);
      alt.assetIds[code] = created.id;
    }

    const duplicate = await altCall(page, 'POST', 'accounting/fixed-assets', { ...base, code: 'FA-DAY-GAIN', name: 'dup' });
    expect(duplicate.status, `a duplicate asset code is refused: ${duplicate.text}`).toBe(409);

    const before = await altBalances(page);
    for (const month of [1, 2, 3]) {
      const run = await altApi<{ charged: Array<{ code: string; amount: string }>; totalCharged: string; entryNumbers: string[] }>(
        page,
        'POST',
        'accounting/fixed-assets/depreciation-runs',
        { year: 1405, month },
        200,
      );
      // 120,000,000 over 12 months straight line: exactly 10,000,000 per asset per month.
      expect(run.charged.map((c) => c.code).sort()).toEqual(['FA-DAY-GAIN', 'FA-DAY-KEEP', 'FA-DAY-LOSS']);
      for (const charge of run.charged) expect(rials(charge.amount), `${charge.code} month ${month}`).toBe(10_000_000n);
      expect(rials(run.totalCharged)).toBe(30_000_000n);
      expect(run.entryNumbers).toHaveLength(3);
    }

    // A month is charged once: repeating month 3 charges nothing.
    const repeat = await altApi<{ charged: unknown[]; skipped: Array<{ reason: string }> }>(
      page,
      'POST',
      'accounting/fixed-assets/depreciation-runs',
      { year: 1405, month: 3 },
      200,
    );
    expect(repeat.charged).toHaveLength(0);
    expect(repeat.skipped.every((s) => s.reason === 'ALREADY_DONE')).toBe(true);

    // 3 assets x 3 months x 10,000,000: expense debit and accumulated-depreciation credit, both 90,000,000.
    const after = await altBalances(page);
    expect((after['5060'] ?? 0n) - (before['5060'] ?? 0n), 'depreciation expense 5060').toBe(90_000_000n);
    expect((after['1120'] ?? 0n) - (before['1120'] ?? 0n), 'accumulated depreciation 1120').toBe(-90_000_000n);

    const rows = await altApi<Array<{ code: string; accumulatedDepreciation: Money; netBookValue: Money; status: string }>>(
      page,
      'GET',
      'accounting/fixed-assets',
      undefined,
      200,
    );
    const gain = rows.find((r) => r.code === 'FA-DAY-GAIN');
    expect(gain, 'asset in the register').toBeDefined();
    expect(rials(gain!.accumulatedDepreciation)).toBe(30_000_000n);
    expect(rials(gain!.netBookValue)).toBe(90_000_000n);
  });

  test('10g fixed-asset disposal posts a balanced voucher with the gain or the loss [#1473 S8]', async ({ page }) => {
    const before = await altBalances(page);
    const dispose = (id: number, proceeds: string) =>
      altApi<{
        status: string;
        accumulatedDepreciation: string;
        netBookValue: string;
        gain: string;
        loss: string;
        journalEntryId: number;
      }>(
        page,
        'POST',
        `accounting/fixed-assets/${id}/dispose`,
        { date: '2026-06-22', proceeds, settlementAccountCode: '1011' },
        200,
      );
    type Voucher2 = AltEntry & { totalDebit: Money; totalCredit: Money };

    // Book value 120M - 30M = 90M. Proceeds 100M: gain 10M.
    const gain = await dispose(alt.assetIds['FA-DAY-GAIN'], '100000000.00');
    expect(gain.status).toBe('DISPOSED');
    expect(rials(gain.accumulatedDepreciation)).toBe(30_000_000n);
    expect(rials(gain.netBookValue)).toBe(90_000_000n);
    expect(rials(gain.gain)).toBe(10_000_000n);
    expect(rials(gain.loss)).toBe(0n);
    const gainVoucher = await altApi<Voucher2>(page, 'GET', `accounting/journal-entries/${gain.journalEntryId}`, undefined, 200);
    expect(gainVoucher.status).toBe('POSTED');
    expect(lineKeys(gainVoucher.lines), 'gain voucher lines').toEqual(
      ['1120|30000000|0', '1011|100000000|0', '1113|0|120000000', '4050|0|10000000'].sort(),
    );
    expect(rials(gainVoucher.totalDebit)).toBe(130_000_000n);
    expect(rials(gainVoucher.totalCredit)).toBe(130_000_000n);

    // Proceeds 80M: loss 10M.
    const loss = await dispose(alt.assetIds['FA-DAY-LOSS'], '80000000.00');
    expect(rials(loss.gain)).toBe(0n);
    expect(rials(loss.loss)).toBe(10_000_000n);
    const lossVoucher = await altApi<Voucher2>(page, 'GET', `accounting/journal-entries/${loss.journalEntryId}`, undefined, 200);
    expect(lineKeys(lossVoucher.lines), 'loss voucher lines').toEqual(
      ['1120|30000000|0', '1011|80000000|0', '1113|0|120000000', '5070|10000000|0'].sort(),
    );
    expect(rials(lossVoucher.totalDebit)).toBe(120_000_000n);
    expect(rials(lossVoucher.totalCredit)).toBe(120_000_000n);

    // A disposed asset cannot be sold again.
    const again = await altCall(page, 'POST', `accounting/fixed-assets/${alt.assetIds['FA-DAY-GAIN']}/dispose`, {
      date: '2026-06-22',
      proceeds: '1.00',
      settlementAccountCode: '1011',
    });
    expect(again.status, `second disposal is refused: ${again.text}`).toBe(409);

    const after = await altBalances(page);
    const delta = (code: string) => (after[code] ?? 0n) - (before[code] ?? 0n);
    expect(delta('1120'), 'two assets leave the accumulated depreciation').toBe(60_000_000n);
    expect(delta('4050'), 'gain on disposal').toBe(-10_000_000n);
    expect(delta('5070'), 'loss on disposal').toBe(10_000_000n);
    expect(delta('1011'), 'cash proceeds').toBe(180_000_000n);
    expect(delta('1113'), 'asset cost leaves the books').toBe(-240_000_000n);
  });

  test('10h a write into a locked period is refused with 423: depreciation run and disposal [#1473 S8]', async ({ page }) => {
    // Month 4 of 1405 ends 2026-07-22. Lock July 2026.
    await altApi(
      page,
      'POST',
      'accounting/period-locks',
      { periodStart: '2026-07-01', periodEnd: '2026-07-31', reason: 'S8 lock check' },
      201,
    );
    const before = await altBalances(page);

    const run = await altCall(page, 'POST', 'accounting/fixed-assets/depreciation-runs', { year: 1405, month: 4 });
    expect(run.status, `depreciation into a locked month: ${run.text}`).toBe(423);

    const sale = await altCall(page, 'POST', `accounting/fixed-assets/${alt.assetIds['FA-DAY-KEEP']}/dispose`, {
      date: '2026-07-10',
      proceeds: '50000000.00',
      settlementAccountCode: '1011',
    });
    expect(sale.status, `disposal inside a locked period: ${sale.text}`).toBe(423);

    expect(await altBalances(page), 'the refused writes left the ledger untouched').toEqual(before);
    const rows = await altApi<Array<{ code: string; status: string }>>(page, 'GET', 'accounting/fixed-assets', undefined, 200);
    expect(rows.find((r) => r.code === 'FA-DAY-KEEP')?.status, 'the asset is still active').toBe('ACTIVE');
  });

  test('10i close checklist: the year has no draft or unbalanced voucher, so it is closeable [#1473, #1603]', async ({ page }) => {
    expect(state.fiscalYearId).toBeGreaterThan(0);
    const res = await page.request.get(
      `/api/backend/enterprise-hub/accounting/fiscal-years/${state.fiscalYearId}/close-checklist`,
      { headers: headers() },
    );
    const text = await res.text();
    if (res.status() === 404) {
      // The checklist route comes with PR #1603; skip until it is merged.
      test.info().annotations.push({ type: 'skipped', description: 'close-checklist route not merged yet (#1603)' });
      return;
    }
    expect(res.status(), `GET close-checklist: ${text}`).toBe(200);
    expect((JSON.parse(text) as { closeable: boolean }).closeable, `close checklist: ${text}`).toBe(true);
  });

  test('11 period close: close fiscal year 1405 into 1406 and verify closing vouchers [T91+T102]', async ({ page }) => {
    expect(state.fiscalYearId).toBeGreaterThan(0);

    const closed = await postApi<{
      year: { id: number; status: string };
      nextYear: { id: number; status: string };
      entryNumbers: string[];
    }>(page, `accounting/fiscal-years/${state.fiscalYearId}/close`, { nextYear: { ...FISCAL_YEAR_1406 } }, 200);
    expect(closed.year.status).toBe('CLOSED');
    expect(closed.nextYear.status).toBe('OPEN');
    expect(closed.entryNumbers).toHaveLength(4);

    state.nextFiscalYearId = closed.nextYear.id;

    const [summaryNumber, retainedNumber, closingNumber, openingNumber] = closed.entryNumbers;
    expect(summaryNumber, 'summary closing voucher number').toBe(`FC-${state.fiscalYearId}-1-1`);
    expect(retainedNumber, 'retained earnings voucher number').toBe(`FC-${state.fiscalYearId}-1-2`);
    expect(closingNumber, 'permanent closing voucher number').toBe(`FC-${state.fiscalYearId}-1-3`);
    expect(openingNumber, 'next year opening voucher number').toBe(`FO-${state.fiscalYearId}-1`);

    // Verify closing vouchers and lines via accounting API:
    // 1. Summary voucher closes temporary accounts (4020, 5020, 5030, 5050, 5110) to 3050
    const summaryEntries = await getApi<{ data: Array<{ id: number; entryNumber: string; entryType: string }> }>(
      page,
      `accounting/journal-entries?entryNumber=${encodeURIComponent(summaryNumber)}`,
    );
    const summaryEntry = summaryEntries.data.find((e) => e.entryNumber === summaryNumber);
    expect(summaryEntry, `journal entry ${summaryNumber} found`).toBeDefined();
    expect(summaryEntry!.entryType).toBe('CLOSING_TEMP');
    await expectVoucherLines(page, summaryEntry!.id, EXPECTED_YEAR_END_CLOSING.summaryLines);

    // 2. Retained earnings voucher transfers 10M net loss from 3050 to 3040
    const retainedEntries = await getApi<{ data: Array<{ id: number; entryNumber: string; entryType: string }> }>(
      page,
      `accounting/journal-entries?entryNumber=${encodeURIComponent(retainedNumber)}`,
    );
    const retainedEntry = retainedEntries.data.find((e) => e.entryNumber === retainedNumber);
    expect(retainedEntry, `journal entry ${retainedNumber} found`).toBeDefined();
    expect(retainedEntry!.entryType).toBe('CLOSING_TEMP');
    await expectVoucherLines(page, retainedEntry!.id, EXPECTED_YEAR_END_CLOSING.retainedLines);

    // 3. Permanent closing voucher closes balance sheet accounts to 0
    const closingEntries = await getApi<{ data: Array<{ id: number; entryNumber: string; entryType: string }> }>(
      page,
      `accounting/journal-entries?entryNumber=${encodeURIComponent(closingNumber)}`,
    );
    const closingEntry = closingEntries.data.find((e) => e.entryNumber === closingNumber);
    expect(closingEntry, `journal entry ${closingNumber} found`).toBeDefined();
    expect(closingEntry!.entryType).toBe('CLOSING_PERM');
    await expectVoucherLines(page, closingEntry!.id, EXPECTED_YEAR_END_CLOSING.closingLines);

    // 4. Next year opening voucher establishes permanent balances in fiscal year 1406
    const openingEntries = await getApi<{ data: Array<{ id: number; entryNumber: string; entryType: string }> }>(
      page,
      `accounting/journal-entries?entryNumber=${encodeURIComponent(openingNumber)}`,
    );
    const openingEntry = openingEntries.data.find((e) => e.entryNumber === openingNumber);
    expect(openingEntry, `journal entry ${openingNumber} found`).toBeDefined();
    expect(openingEntry!.entryType).toBe('OPENING_AUTO');
    await expectVoucherLines(page, openingEntry!.id, EXPECTED_YEAR_END_CLOSING.nextYearOpeningLines);

    // Assert that in next year (1406), temporary accounts have zero opening balance
    // and retained earnings (3040) carries the 10M loss as opening debit
    const nextTrial = await getApi<TrialBalance>(
      page,
      `accounting/reports/trial-balance?columns=6&fiscalYearId=${state.nextFiscalYearId}`,
    );
    expect(nextTrial.balanced, 'next year trial balance is balanced').toBe(true);
    const nextByCode = new Map(
      nextTrial.rows.map((r) => [r.code, { debit: rials(r.openingDebit), credit: rials(r.openingCredit) }]),
    );
    for (const tempCode of ['4020', '5020', '5030', '5050', '5110']) {
      const row = nextByCode.get(tempCode);
      if (row) {
        expect(row.debit, `temporary account ${tempCode} has 0 opening debit in next year`).toBe(0n);
        expect(row.credit, `temporary account ${tempCode} has 0 opening credit in next year`).toBe(0n);
      }
    }
    expect(nextByCode.get('3040')?.debit, '3040 opening debit in 1406 carries the 10M loss').toBe(10_000_000n);

    const locks = await getApi<Array<{ id: number; active: boolean }>>(page, 'accounting/period-locks');
    const activeLock = locks.find((l) => l.active);
    expect(activeLock, 'closing the year left an active period lock').toBeDefined();
    state.lockId = activeLock!.id;
  });

  test('12 reopen refused: posting into the closed year and a plain unlock are rejected [T91]', async ({ page }) => {
    expect(state.lockId, 'step 11 recorded the period lock').toBeGreaterThan(0);

    const late = await page.request.post('/api/backend/enterprise-hub/accounting/journal-entries', {
      headers: headers(),
      data: {
        entryNumber: 'LATE-01',
        date: '2026-06-01T12:00:00.000Z',
        description: 'سند غیرمجاز در سال بسته',
        lines: [
          { accountCode: '1011', debit: '1000.00', credit: '0.00' },
          { accountCode: '3010', debit: '0.00', credit: '1000.00' },
        ],
      },
    });
    const lateText = await late.text();
    expect(late.status(), `late voucher is refused with 423 Locked: ${lateText}`).toBe(423);

    const unlock = await page.request.post(
      `/api/backend/enterprise-hub/accounting/period-locks/${state.lockId}/unlock`,
      { headers: headers(), data: { reason: 'تلاش غیرمجاز برای بازگشایی' } },
    );
    const unlockText = await unlock.text();
    expect(unlock.status(), `unlock of a closed-year lock is refused with 409: ${unlockText}`).toBe(409);
    expect(unlockText).toContain('سال مالی بسته');
  });

  // ---------------------------------------------------------------------------------------------
  // Steps 12a-12e (#1473 S10): the period lock of step 11 must also stop invoicing and treasury writes.
  // The closed year 1405 is locked (2026-03-21 .. 2027-03-20).
  // ---------------------------------------------------------------------------------------------

  const lockedTreasury = (kind: 'receipt' | 'payment') => ({
    kind,
    partyType: kind === 'receipt' ? 'customer' : 'supplier',
    partyCode: kind === 'receipt' ? CUSTOMER.code : SUPPLIER.code,
    partyName: kind === 'receipt' ? CUSTOMER.name : SUPPLIER.name,
    docDate: '2026-06-01',
    methods: [{ method: 'cash', amount: '1000000.00' }],
    description: 'S10 write into the locked period',
  });
  let lockedDraftInvoiceId = '';

  test('12a a draft sales invoice can still be created in a closed year (nothing is posted yet) [#1473 S10]', async ({ page }) => {
    const draft = await postApi<InvoiceRecord>(
      page,
      'invoicing',
      {
        direction: 'SALE',
        einvoiceType: 1,
        sellerInfo: { name: state.orgName },
        buyerInfo: { name: CUSTOMER.name, nationalId: CUSTOMER.nationalId, partyCode: CUSTOMER.code },
        items: [
          {
            itemId: state.stockItemId,
            sku: DAY_ITEM.sku,
            quantity: 1,
            unitPrice: Number(DAY_ITEM.saleUnitPrice),
            vatRate: DAY_ITEM.vatRate,
          },
        ],
        status: 'DRAFT',
      },
      201,
    );
    expect(draft.status).toBe('DRAFT');
    expect(draft.journalEntryId).toBeNull();
    lockedDraftInvoiceId = draft.id;
  });

  test('12b issuing a sales invoice into the locked period is refused with 423 [#1473 S10]', async ({ page }) => {
    // #1605
    expect(lockedDraftInvoiceId, 'step 12a created the draft').toBeTruthy();
    const res = await page.request.patch(`/api/backend/enterprise-hub/invoicing/${lockedDraftInvoiceId}`, {
      headers: headers(),
      data: { status: 'ISSUED' },
    });
    const text = await res.text();
    expect(res.status(), `PATCH invoicing status=ISSUED in a locked period: ${text}`).toBe(423);
  });

  test('12c the invoice issued into the locked period never reaches the ledger [#1473 S10]', async ({ page }) => {
    // Whatever the HTTP answer of step 12b is, the ledger must stay closed: no voucher for the invoice.
    let latest = await getApi<InvoiceRecord>(page, `invoicing/${lockedDraftInvoiceId}`);
    if (latest.status === 'ISSUED') {
      // Today's behaviour (bug of step 12b): issued, and the worker records why it could not post.
      await expect
        .poll(
          async () => {
            latest = await getApi<InvoiceRecord>(page, `invoicing/${lockedDraftInvoiceId}`);
            return latest.postingError;
          },
          { message: 'the worker refused to post into the locked period', timeout: 20_000, intervals: [250, 500, 1_000] },
        )
        .not.toBeNull();
    }
    expect(latest.journalEntryId, 'no voucher was posted for the invoice').toBeNull();
  });

  test('12d a treasury receipt dated in the locked period is refused with 423 [#1473 S10]', async ({ page }) => {
    const before = await getApi<unknown[]>(page, 'treasury/documents');
    const res = await page.request.post('/api/backend/enterprise-hub/treasury/documents', {
      headers: headers(),
      data: lockedTreasury('receipt'),
    });
    const text = await res.text();
    expect(res.status(), `receipt in a locked period: ${text}`).toBe(423);
    expect(await getApi<unknown[]>(page, 'treasury/documents'), 'no receipt document was saved').toHaveLength(before.length);
  });

  test('12e a treasury payment dated in the locked period is refused with 423 [#1473 S10]', async ({ page }) => {
    const before = await getApi<unknown[]>(page, 'treasury/documents');
    const res = await page.request.post('/api/backend/enterprise-hub/treasury/documents', {
      headers: headers(),
      data: lockedTreasury('payment'),
    });
    const text = await res.text();
    expect(res.status(), `payment in a locked period: ${text}`).toBe(423);
    expect(await getApi<unknown[]>(page, 'treasury/documents'), 'no payment document was saved').toHaveLength(before.length);
  });

  test('13 electronic commercial books: export statutory books for 1405 with separate scopes and units [T102]', async ({ page }) => {
    // 1. Presets endpoint returns valid periods
    const presets = await getApi<{ presets: Array<{ key: string; label: string }> }>(
      page,
      'tax-compliance/reports/electronic-books/presets?year=1405',
    );
    expect(presets.presets.length, 'presets are returned for year 1405').toBeGreaterThan(0);

    const scopes = ['opening', 'operational', 'closing_temp', 'closing_perm'] as const;

    // 2. Preview for each voucher scope in both rial and million_rial units
    for (const scope of scopes) {
      const previewRial = await getApi<{
        rowCount: number;
        roundingDifference: string;
        voucherScope: string;
        unit: string;
      }>(page, `tax-compliance/reports/electronic-books/preview?year=1405&voucherScope=${scope}&unit=rial`);
      expect(previewRial.voucherScope).toBe(scope);
      expect(previewRial.unit).toBe('rial');
      expect(previewRial.roundingDifference, `scope ${scope} rial rounding difference is 0`).toBe('0');
      expect(previewRial.rowCount, `scope ${scope} rial preview has rows`).toBeGreaterThan(0);

      const previewMillion = await getApi<{
        rowCount: number;
        roundingDifference: string;
        voucherScope: string;
        unit: string;
      }>(page, `tax-compliance/reports/electronic-books/preview?year=1405&voucherScope=${scope}&unit=million_rial`);
      expect(previewMillion.voucherScope).toBe(scope);
      expect(previewMillion.unit).toBe('million_rial');
      expect(previewMillion.roundingDifference, `scope ${scope} million_rial rounding difference is 0`).toBe('0');
      expect(previewMillion.rowCount, `scope ${scope} million_rial preview has rows`).toBeGreaterThan(0);
    }

    // 3. Export CSV and assert separate files, unit settings, and balanced debits/credits
    for (const scope of scopes) {
      const expected = EXPECTED_ELECTRONIC_BOOKS_SCOPES[scope];

      // A. Unit: rial
      const resRial = await page.request.get(
        `/api/backend/enterprise-hub/tax-compliance/reports/electronic-books?year=1405&voucherScope=${scope}&unit=rial&format=csv`,
        { headers: headers() },
      );
      expect(resRial.status(), `GET electronic-books ${scope} rial CSV status`).toBe(200);
      const dispRial = resRial.headers()['content-disposition'] ?? '';
      expect(dispRial, `scope ${scope} rial separate file name in Content-Disposition`).toContain(
        `attachment; filename="electronic-books-1405-${scope}.csv"`,
      );
      expect(resRial.headers()['x-electronic-books-unit'], 'header unit is rial').toBe('rial');
      expect(resRial.headers()['x-electronic-books-rounding-diff'], 'header rounding difference is 0').toBe('0');

      const csvTextRial = await resRial.text();
      const rowsRial = parseCsvRows(csvTextRial);
      expect(rowsRial.length, `scope ${scope} rial CSV row count`).toBeGreaterThan(1);
      const headerRowRial = rowsRial[0];
      expect(headerRowRial[6], 'column 6 header in rials').toContain('گردش بدهکار (ریال)');
      expect(headerRowRial[7], 'column 7 header in rials').toContain('گردش بستانکار (ریال)');

      let debitSumRial = 0n;
      let creditSumRial = 0n;
      for (const row of rowsRial.slice(1)) {
        debitSumRial += parseRials(row[6]);
        creditSumRial += parseRials(row[7]);
      }
      expect(debitSumRial, `scope ${scope} rial debits equal credits`).toBe(creditSumRial);
      expect(debitSumRial, `scope ${scope} rial total matches expected`).toBe(expected.totalDebit);

      // B. Unit: million_rial
      const resMillion = await page.request.get(
        `/api/backend/enterprise-hub/tax-compliance/reports/electronic-books?year=1405&voucherScope=${scope}&unit=million_rial&format=csv`,
        { headers: headers() },
      );
      expect(resMillion.status(), `GET electronic-books ${scope} million_rial CSV status`).toBe(200);
      const dispMillion = resMillion.headers()['content-disposition'] ?? '';
      expect(dispMillion, `scope ${scope} million separate file name in Content-Disposition`).toContain(
        `attachment; filename="electronic-books-1405-${scope}.csv"`,
      );
      expect(resMillion.headers()['x-electronic-books-unit'], 'header unit is million_rial').toBe('million_rial');
      expect(resMillion.headers()['x-electronic-books-rounding-diff'], 'header rounding difference is 0').toBe('0');

      const csvTextMillion = await resMillion.text();
      const rowsMillion = parseCsvRows(csvTextMillion);
      expect(rowsMillion.length, `scope ${scope} million_rial CSV row count`).toBeGreaterThan(1);
      const headerRowMillion = rowsMillion[0];
      expect(headerRowMillion[6], 'column 6 header in million rials').toContain('گردش بدهکار (میلیون ریال)');
      expect(headerRowMillion[7], 'column 7 header in million rials').toContain('گردش بستانکار (میلیون ریال)');

      let debitSumMillion = 0n;
      let creditSumMillion = 0n;
      for (const row of rowsMillion.slice(1)) {
        debitSumMillion += parseMillionRialsToRials(row[6]);
        creditSumMillion += parseMillionRialsToRials(row[7]);
      }
      expect(debitSumMillion, `scope ${scope} million_rial debits equal credits`).toBe(creditSumMillion);
      expect(debitSumMillion, `scope ${scope} million_rial total matches expected`).toBe(expected.totalDebit);

      // C. XLSX format auto-selected for <= 1000 rows
      const resXlsx = await page.request.get(
        `/api/backend/enterprise-hub/tax-compliance/reports/electronic-books?year=1405&voucherScope=${scope}&unit=million_rial`,
        { headers: headers() },
      );
      expect(resXlsx.status(), `GET electronic-books ${scope} XLSX status`).toBe(200);
      expect(resXlsx.headers()['content-type']).toContain('spreadsheetml');
      const dispXlsx = resXlsx.headers()['content-disposition'] ?? '';
      expect(dispXlsx).toContain(`attachment; filename="electronic-books-1405-${scope}.xlsx"`);
    }

    // 4. Verify opening voucher of next year (1406) exports as a balanced separate opening file
    const res1406Opening = await page.request.get(
      '/api/backend/enterprise-hub/tax-compliance/reports/electronic-books?year=1406&voucherScope=opening&unit=rial&format=csv',
      { headers: headers() },
    );
    expect(res1406Opening.status()).toBe(200);
    expect(res1406Opening.headers()['content-disposition']).toContain(
      'attachment; filename="electronic-books-1406-opening.csv"',
    );
    const rows1406 = parseCsvRows(await res1406Opening.text());
    expect(rows1406.length).toBeGreaterThan(1);
    let debit1406 = 0n;
    let credit1406 = 0n;
    for (const row of rows1406.slice(1)) {
      debit1406 += parseRials(row[6]);
      credit1406 += parseRials(row[7]);
    }
    expect(debit1406, '1406 opening voucher debits equal credits').toBe(credit1406);
    expect(debit1406, '1406 opening voucher carries forward 1,093M Rials').toBe(1_093_000_000n);
  });
});

// =============================================================================================
// #1473 S11 (report PDF/XLSX figures) and S12 (VAT return against the ledger VAT accounts, VAT
// return exports, e-invoice packet). A fresh tenant of its own, so the figures here are exact and
// independent of the main tenant (closed year, step 12b) and of the other steps.
// =============================================================================================

const PERSIAN_DIGIT_CHARS = '۰۱۲۳۴۵۶۷۸۹';

/** Text items of every page of a PDF, each item one drawn run (a number, a label, a code). */
async function pdfTextItems(body: Buffer): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(body), verbosity: 0 }).promise;
  const out: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    for (const item of content.items) if ('str' in item && item.str !== '') out.push(item.str);
  }
  return out;
}

/** A money item of the PDF: Persian digits with thousands separators. Whole rials only (null otherwise). */
function pdfMoney(item: string): bigint | null {
  if (!new RegExp(`^[${PERSIAN_DIGIT_CHARS}٬]+$`).test(item)) return null;
  const ascii = [...item]
    .filter((c) => c !== '٬')
    .map((c) => PERSIAN_DIGIT_CHARS.indexOf(c))
    .join('');
  return BigInt(ascii);
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Money cells of a PDF, in drawing order. A negative amount is drawn in brackets; compare absolute values. */
const pdfAmounts = (items: string[]) => items.map(pdfMoney).filter((v): v is bigint => v !== null);

/** Amounts that follow the first item equal to `label`, up to the next non-money item. */
function amountsAfterLabel(items: string[], label: string): bigint[] {
  // The PDF turns half-spaces into spaces and mirrors brackets: compare labels without both.
  const norm = (s: string) => s.replace(/[\u200c\s()]/g, '').normalize('NFC');
  const at = items.findIndex((s) => norm(s) === norm(label));
  expect(at, `the PDF has the label "${label}"`).toBeGreaterThanOrEqual(0);
  const out: bigint[] = [];
  for (let i = at + 1; i < items.length; i++) {
    if (items[i] === '(' || items[i] === ')') continue;
    const v = pdfMoney(items[i]);
    if (v === null) break;
    out.push(v);
  }
  return out;
}

/** Cell values of the first sheet of an XLSX (stored or deflated zip entries), as plain strings. */
function xlsxSheetValues(body: Buffer): string[] {
  const eocd = body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd, 'XLSX has a zip end record').toBeGreaterThanOrEqual(0);
  const count = body.readUInt16LE(eocd + 10);
  let p = body.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = body.readUInt16LE(p + 10);
    const size = body.readUInt32LE(p + 20);
    const nameLen = body.readUInt16LE(p + 28);
    const extraLen = body.readUInt16LE(p + 30);
    const commentLen = body.readUInt16LE(p + 32);
    const localAt = body.readUInt32LE(p + 42);
    const name = body.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== 'xl/worksheets/sheet1.xml') continue;
    const dataAt = localAt + 30 + body.readUInt16LE(localAt + 26) + body.readUInt16LE(localAt + 28);
    const raw = body.subarray(dataAt, dataAt + size);
    const xml = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
    return [...xml.matchAll(/<(?:v|t[^>]*)>([^<]*)<\/(?:v|t)>/g)].map((m) => m[1]);
  }
  throw new Error('xl/worksheets/sheet1.xml not found in the XLSX');
}

/** Numeric XLSX cells as whole rials (absolute). */
const xlsxAmounts = (body: Buffer) =>
  xlsxSheetValues(body)
    .filter((v) => /^-?\d+(\.\d+)?$/.test(v))
    .map((v) => {
      const [whole, frac = ''] = v.replace('-', '').split('.');
      expect(frac.replace(/0/g, ''), `XLSX amount ${v} is whole rials`).toBe('');
      return BigInt(whole);
    });

test.describe('Accountant day · S11 report exports and S12 VAT vs ledger', () => {
  test.describe.configure({ mode: 'serial' });
  test.use({ sessionKind: 'accountant' });

  const x = { token: '', fiscalYearId: 0, saleInvoiceId: '', vatQuarter: 0 };
  const FY = FISCAL_YEAR_1405;

  test.beforeEach(async ({ baseURL }, testInfo) => {
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `this gate writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to the local sandbox)`,
    );
  });

  const url = (route: string) => `/api/backend/enterprise-hub/${route}`;
  const auth = () => {
    expect(x.token, 'step 30 signed up the tenant').toBeTruthy();
    return { Authorization: `Bearer ${x.token}` };
  };
  async function get<T>(page: Page, route: string): Promise<T> {
    const res = await page.request.get(url(route), { headers: auth() });
    const text = await res.text();
    expect(res.status(), `GET ${route}: ${text.slice(0, 300)}`).toBe(200);
    return JSON.parse(text) as T;
  }
  async function send<T>(page: Page, method: 'POST' | 'PUT' | 'PATCH', route: string, data: unknown, status: number): Promise<T> {
    const res = await page.request.fetch(url(route), { method, headers: auth(), data });
    const text = await res.text();
    expect(res.status(), `${method} ${route}: ${text.slice(0, 300)}`).toBe(status);
    return (text ? JSON.parse(text) : null) as T;
  }
  async function download(page: Page, route: string, type: RegExp): Promise<Buffer> {
    const res = await page.request.get(url(route), { headers: auth() });
    expect(res.status(), `GET ${route}`).toBe(200);
    expect(res.headers()['content-type'], `content type of ${route}`).toMatch(type);
    return Buffer.from(await res.body());
  }
  const pdf = async (page: Page, route: string) => {
    const body = await download(page, route, /application\/pdf/);
    expect(body.subarray(0, 4).toString('latin1'), 'PDF header').toBe('%PDF');
    return pdfTextItems(body);
  };
  const xlsx = async (page: Page, route: string) =>
    xlsxAmounts(await download(page, route, /spreadsheetml\.sheet/));
  const q = () => `fiscalYearId=${x.fiscalYearId}`;
  const money = (v: number | string) => rials(v);

  async function postVoucherX(page: Page, v: Voucher) {
    await send(
      page,
      'POST',
      'accounting/journal-entries',
      {
        entryNumber: v.entryNumber,
        date: `${v.date}T12:00:00.000Z`,
        description: v.description,
        lines: v.lines.map((l) => ({
          accountCode: l.code,
          debit: `${l.debit}.00`,
          credit: `${l.credit}.00`,
          ...(l.partyCode ? { partyCode: l.partyCode } : {}),
        })),
      },
      201,
    );
  }

  async function issuedAndPosted(page: Page, id: string): Promise<void> {
    await expect
      .poll(
        async () => {
          const inv = await get<{ journalEntryId: number | null; postingError: string | null }>(page, `invoicing/${id}`);
          expect(inv.postingError, `invoice ${id} posting error`).toBeNull();
          return inv.journalEntryId;
        },
        { message: `wait for the worker to post invoice ${id}`, timeout: 20_000, intervals: [250, 500, 1_000] },
      )
      .not.toBeNull();
  }

  test('30 fresh tenant with the sales and purchase flow: opening, sale, receipt, purchase [#1473 S11+S12]', async ({ page }) => {
    const suffix = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const password = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
    const orgName = `شرکت گزارش ${suffix}`;
    const res = await page.request.post('/api/backend/auth/signup', {
      data: {
        email: `accountant_c_${suffix}@example.com`,
        username: `accc_${suffix}`,
        password,
        displayName: 'Accountant Day C',
        organizationName: orgName,
        acceptTerms: true,
      },
    });
    const text = await res.text();
    expect(res.status(), `POST auth/signup: ${text.replace(password, '***')}`).toBe(201);
    x.token = (JSON.parse(text) as { accessToken: string }).accessToken;
    expect(x.token).toBeTruthy();

    await send(page, 'POST', 'accounting/chart-templates/iran-trading/apply', {}, 200);
    x.fiscalYearId = (await send<{ id: number }>(page, 'POST', 'accounting/fiscal-years', { ...FY }, 201)).id;
    await send(page, 'POST', `accounting/fiscal-years/${x.fiscalYearId}/adjustment-period`, { open: true }, 200);
    await postVoucherX(page, OPENING_VOUCHER);
    await send(page, 'POST', `accounting/fiscal-years/${x.fiscalYearId}/adjustment-period`, { open: false }, 200);
    await send(page, 'PUT', 'posting-rules/invoice.sale.issue/roles/revenue', { accountCode: '4020' }, 204);

    const item = await send<{ id: number }>(
      page,
      'POST',
      'inventory/items',
      { sku: DAY_ITEM.sku, barcode: DAY_ITEM.barcode, name: DAY_ITEM.name },
      201,
    );
    await send(
      page,
      'POST',
      'inventory/movements/inbound',
      { sku: DAY_ITEM.sku, quantity: DAY_ITEM.openingQty, unitPurchaseCost: Number(DAY_ITEM.openingCost), reference: 'S11 opening stock' },
      201,
    );
    await send(page, 'POST', 'parties', { code: CUSTOMER.code, name: CUSTOMER.name, role: 'customer' }, 201);
    await send(page, 'POST', 'parties', { code: SUPPLIER.code, name: SUPPLIER.name, role: 'supplier' }, 201);

    const draft = await send<{ id: string }>(
      page,
      'POST',
      'invoicing',
      {
        direction: 'SALE',
        einvoiceType: 1,
        sellerInfo: { name: orgName },
        buyerInfo: { name: CUSTOMER.name, nationalId: CUSTOMER.nationalId, partyCode: CUSTOMER.code },
        items: [{ itemId: item.id, sku: DAY_ITEM.sku, quantity: DAY_ITEM.saleQty, unitPrice: Number(DAY_ITEM.saleUnitPrice), vatRate: DAY_ITEM.vatRate }],
        status: 'DRAFT',
      },
      201,
    );
    await send(page, 'PATCH', `invoicing/${draft.id}`, { status: 'ISSUED' }, 200);
    await issuedAndPosted(page, draft.id);
    x.saleInvoiceId = draft.id;

    await postVoucherX(page, RECEIPT_VOUCHER);

    const purchase = await send<{ id: string }>(
      page,
      'POST',
      'invoicing',
      {
        direction: 'PURCHASE',
        sellerInfo: { name: SUPPLIER.name, nationalId: SUPPLIER.nationalId, partyCode: SUPPLIER.code },
        buyerInfo: { name: orgName },
        items: [{ itemId: item.id, sku: DAY_ITEM.sku, quantity: DAY_ITEM.purchaseQty, unitPrice: Number(DAY_ITEM.purchaseUnitCost), vatRate: DAY_ITEM.vatRate }],
        status: 'ISSUED',
      },
      201,
    );
    await issuedAndPosted(page, purchase.id);
  });

  // Hand-computed for this tenant: opening 1,000M + sale (revenue 100M, VAT 10M, COGS 50M) + receipt 60M + purchase (30M + VAT 3M).
  const HAND = {
    totalDebit: 1_143_000_000n,
    revenue: 100_000_000n,
    costOfSales: 50_000_000n,
    netProfit: 50_000_000n,
    totalAssets: 1_093_000_000n,
    totalLiabilities: 43_000_000n,
    totalEquity: 1_050_000_000n,
  };

  test('31 trial balance PDF and XLSX carry every row and the totals of the JSON report [#1473 S11]', async ({ page }) => {
    const tb = await get<{
      balanced: boolean;
      rows: Array<Record<string, string | number>>;
      totals: Record<string, string | number>;
    }>(page, `accounting/reports/trial-balance?columns=6&${q()}`);
    expect(tb.balanced).toBe(true);
    expect(money(tb.totals.endingDebit)).toBe(HAND.totalDebit);
    expect(money(tb.totals.endingCredit)).toBe(HAND.totalDebit);

    const items = await pdf(page, `accounting/reports/export/trial-balance?format=pdf&columns=6&${q()}`);
    const order = ['openingDebit', 'openingCredit', 'periodDebit', 'periodCredit', 'endingDebit', 'endingCredit'];
    const isCode = (s: string) => /^[0-9A-Za-z]+$/.test(s);
    for (const row of tb.rows) {
      const at = items.findIndex((s) => s === String(row.code));
      expect(at, `PDF has the row of account ${row.code}`).toBeGreaterThanOrEqual(0);
      let end = at + 1;
      while (end < items.length && !isCode(items[end]) && items[end] !== 'جمع') end++;
      expect(pdfAmounts(items.slice(at + 1, end)), `PDF amounts of account ${row.code}`).toEqual(
        order.map((k) => abs(money(row[k] as string | number))),
      );
    }
    expect(amountsAfterLabel(items, 'جمع'), 'PDF totals row').toEqual(order.map((k) => abs(money(tb.totals[k]))));

    const cells = await xlsx(page, `accounting/reports/export/trial-balance?format=xlsx&columns=6&${q()}`);
    for (const k of order) expect(cells, `XLSX has the ${k} total`).toContain(abs(money(tb.totals[k])));
    expect(cells, 'XLSX has the VAT payable balance').toContain(10_000_000n);
  });

  test('32 balance sheet PDF carries the assets, liabilities and equity totals [#1473 S11]', async ({ page }) => {
    const bs = await get<{ totalAssets: string | number; totalLiabilities: string | number; totalEquity: string | number; totalLiabilitiesAndEquity: string | number }>(
      page,
      `accounting/reports/balance-sheet?${q()}`,
    );
    expect(money(bs.totalAssets)).toBe(HAND.totalAssets);
    expect(money(bs.totalLiabilities)).toBe(HAND.totalLiabilities);
    expect(money(bs.totalEquity)).toBe(HAND.totalEquity);
    const items = await pdf(page, `accounting/reports/export/balance-sheet?format=pdf&${q()}`);
    expect(amountsAfterLabel(items, 'جمع دارایی‌ها')[0]).toBe(HAND.totalAssets);
    expect(amountsAfterLabel(items, 'جمع بدهی‌ها')[0]).toBe(HAND.totalLiabilities);
    expect(amountsAfterLabel(items, 'جمع حقوق مالکانه')[0]).toBe(HAND.totalEquity);
    expect(amountsAfterLabel(items, 'جمع بدهی‌ها و حقوق مالکانه')[0]).toBe(HAND.totalAssets);
  });

  test('33 income statement PDF carries revenue, gross profit and net profit [#1473 S11]', async ({ page }) => {
    const pnl = await get<{ revenue: { total: string | number }; costOfSales: { total: string | number }; grossProfit: string | number; netProfit: string | number }>(
      page,
      `accounting/reports/income-statement?${q()}`,
    );
    expect(money(pnl.revenue.total)).toBe(HAND.revenue);
    expect(money(pnl.costOfSales.total)).toBe(HAND.costOfSales);
    expect(money(pnl.netProfit)).toBe(HAND.netProfit);
    const items = await pdf(page, `accounting/reports/export/income-statement?format=pdf&${q()}`);
    const all = pdfAmounts(items);
    expect(all, 'revenue line').toContain(HAND.revenue);
    expect(all, 'cost of sales line').toContain(HAND.costOfSales);
    expect(amountsAfterLabel(items, 'سود (زیان) ناخالص')[0]).toBe(abs(money(pnl.grossProfit)));
    expect(amountsAfterLabel(items, 'سود (زیان) خالص')[0]).toBe(HAND.netProfit);
  });

  test('34 party statement PDF and XLSX carry the customer debit, credit and closing balance [#1473 S11]', async ({ page }) => {
    const ledger = await get<{ totalDebit: string | number; totalCredit: string | number; closing: string | number }>(
      page,
      `accounting/reports/ledger?accountCode=1020&partyCode=${encodeURIComponent(CUSTOMER.code)}&${q()}`,
    );
    expect(money(ledger.totalDebit)).toBe(110_000_000n);
    expect(money(ledger.totalCredit)).toBe(60_000_000n);
    expect(money(ledger.closing)).toBe(50_000_000n);
    const route = `accounting/reports/export/party-statement?partyCode=${encodeURIComponent(CUSTOMER.code)}&${q()}`;
    const items = await pdf(page, `${route}&format=pdf`);
    expect(amountsAfterLabel(items, 'جمع و مانده پایان دوره'), 'PDF closing row: debit, credit, balance').toEqual([
      110_000_000n,
      60_000_000n,
      50_000_000n,
    ]);
    const cells = await xlsx(page, `${route}&format=xlsx`);
    for (const v of [110_000_000n, 60_000_000n, 50_000_000n]) expect(cells, `XLSX has ${v}`).toContain(v);
  });

  interface VatReturnBody {
    period: { year: number; quarter: number };
    output: { invoiceCount: number; taxableBase: string | number; vat: string | number };
    input: { documentCount: number; taxableBase: string | number; vat: string | number };
    netVat: string | number;
    payable: string | number;
    ledger: { outputAccount: string | null; inputAccount: string | null; netPayable: string | number; difference: string | number; reconciled: boolean };
  }

  test('35 seasonal output and input VAT equal the balances of the ledger VAT accounts [#1473 S12]', async ({ page }) => {
    // The invoices carry today's date: find the one quarter of 1405 that holds them.
    const quarters: VatReturnBody[] = [];
    for (const quarter of [1, 2, 3, 4]) {
      quarters.push(await get<VatReturnBody>(page, `tax-compliance/reports/vat-return?year=1405&quarter=${quarter}`));
    }
    const live = quarters.filter((r) => r.output.invoiceCount > 0);
    expect(live, 'exactly one quarter holds the sale').toHaveLength(1);
    x.vatQuarter = live[0].period.quarter;
    const season = live[0];

    expect(money(season.output.vat)).toBe(SALES_INVOICE.vat);
    expect(money(season.input.vat)).toBe(PURCHASE_INVOICE.vat);
    const seasonal = await get<{ sales: { vat: string | number }; purchases: { inputVat: string | number } }>(
      page,
      `tax-compliance/reports/vat-seasonal?year=1405&quarter=${x.vatQuarter}`,
    );
    expect(money(seasonal.sales.vat)).toBe(SALES_INVOICE.vat);
    expect(money(seasonal.purchases.inputVat)).toBe(PURCHASE_INVOICE.vat);

    // The ledger VAT accounts of the chart: the posting rules book VAT on 2020 (payable) and 1045 (input).
    const tb = await get<{ rows: Array<{ code: string; endingDebit: string | number; endingCredit: string | number }> }>(
      page,
      `accounting/reports/trial-balance?columns=6&${q()}`,
    );
    const balance = (code: string) => {
      const row = tb.rows.find((r) => r.code === code);
      expect(row, `account ${code} is in the trial balance`).toBeDefined();
      return money(row!.endingDebit) - money(row!.endingCredit);
    };
    const outputVatLedger = -balance('2020');
    const inputVatLedger = balance('1045');
    expect(money(season.output.vat), 'output VAT of the seasonal report equals the ledger VAT payable account').toBe(outputVatLedger);
    expect(money(season.input.vat), 'input VAT of the seasonal report equals the ledger VAT input account').toBe(inputVatLedger);

    expect(season.ledger.outputAccount, 'the return reconciles against the VAT payable account').toBe('2020');
    expect(season.ledger.inputAccount, 'the return reconciles against the VAT input account').toBe('1045');
    expect(money(season.ledger.netPayable)).toBe(outputVatLedger - inputVatLedger);
    expect(season.ledger.reconciled).toBe(true);
    expect(money(season.ledger.difference)).toBe(0n);
  });

  test('36 VAT return XLSX and PDF carry the output, input and net VAT of the season [#1473 S12]', async ({ page }) => {
    expect(x.vatQuarter, 'step 35 found the quarter').toBeGreaterThan(0);
    const route = `tax-compliance/reports/vat-return/export?year=1405&quarter=${x.vatQuarter}`;
    const wanted = [
      SALES_INVOICE.net, // taxable sales
      SALES_INVOICE.vat,
      PURCHASE_INVOICE.net, // taxable purchases
      PURCHASE_INVOICE.vat,
      SALES_INVOICE.vat - PURCHASE_INVOICE.vat, // net VAT = payable = ledger net
    ];
    const cells = await xlsx(page, `${route}&format=xlsx`);
    for (const v of wanted) expect(cells, `XLSX has ${v}`).toContain(v);
    const items = await pdf(page, `${route}&format=pdf`);
    const all = pdfAmounts(items);
    for (const v of wanted) expect(all, `PDF has ${v}`).toContain(v);
    expect(amountsAfterLabel(items, 'مالیات قابل پرداخت')[0], 'payable').toBe(7_000_000n);
  });

  test('37 e-invoice packet: sign the sales invoice, the packet and the JWS agree with the invoice and the signature verifies [#1473 S12]', async ({ page }) => {
    // Ad-hoc signing key sent with the request: the stored tenant key needs MOADIAN_KEY_ENCRYPTION_KEY, which the
    // gate stack does not set. The JWS is verified here with the matching public key.
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const signed = await send<{ id: string; taxId: string; invoiceId: string }>(
      page,
      'POST',
      'tax-compliance/sign-invoice',
      { invoiceId: x.saleInvoiceId, privateKeyPem },
      201,
    );
    expect(signed.invoiceId).toBe(x.saleInvoiceId);

    const packet = await get<{
      taxId: string;
      packetType: string;
      signature: { jws: string; algorithm: string };
    }>(page, `tax-compliance/signatures/${signed.id}/packet`);
    expect(packet.packetType).toBe('TAX_INVOICE');
    expect(packet.taxId).toBe(signed.taxId);

    const payload = JSON.parse(Buffer.from(packet.signature.jws.split('.')[1], 'base64url').toString('utf8')) as {
      sub: string;
      invoiceId: string;
      totals: { totalAmount: string | number; totalTax: string | number; finalPayable: string | number };
    };
    expect(payload.sub, 'the JWS subject is the tax id').toBe(packet.taxId);
    expect(payload.invoiceId).toBe(x.saleInvoiceId);
    expect(money(payload.totals.totalAmount)).toBe(SALES_INVOICE.net);
    expect(money(payload.totals.totalTax)).toBe(SALES_INVOICE.vat);
    expect(money(payload.totals.finalPayable)).toBe(SALES_INVOICE.payable);

    const [header, body, signature] = packet.signature.jws.split('.');
    expect(
      crypto.verify('sha256', Buffer.from(`${header}.${body}`), keys.publicKey, Buffer.from(signature, 'base64url')),
      'the RS256 signature of the packet verifies with the public key',
    ).toBe(true);
    const tampered = Buffer.from(JSON.stringify({ ...payload, totals: { ...payload.totals, totalTax: '1.00' } })).toString('base64url');
    expect(
      crypto.verify('sha256', Buffer.from(`${header}.${tampered}`), keys.publicKey, Buffer.from(signature, 'base64url')),
      'a changed total no longer verifies',
    ).toBe(false);

    const again = await page.request.post(url('tax-compliance/sign-invoice'), { headers: auth(), data: { invoiceId: x.saleInvoiceId } });
    expect(again.status(), 'an invoice is signed once').toBe(409);
  });

  test('38 e-invoice idempotent retry: re-submitting the packet keeps one record, same counter/taxId/hash and leaves the ledger unchanged [#1473 S12, #1651]', async ({
    page,
  }) => {
    interface SignatureItem {
      id: string;
      invoiceId: string;
      taxInvoiceNumber: string;
      taxId: string;
      dataHash: string;
      jwsSignature: string;
      status: string;
      referenceNumber: string | null;
    }

    const tbBefore = await get<{
      balanced: boolean;
      rows: Array<{ code: string; endingDebit: string | number; endingCredit: string | number }>;
      totals: { endingDebit: string | number; endingCredit: string | number };
    }>(page, `accounting/reports/trial-balance?columns=6&${q()}`);
    expect(tbBefore.balanced).toBe(true);
    expect(money(tbBefore.totals.endingDebit)).toBe(HAND.totalDebit);

    const beforeList = await get<{ data: SignatureItem[]; total: number }>(
      page,
      `tax-compliance/signatures?invoiceId=${x.saleInvoiceId}`,
    );
    expect(beforeList.total, 'step 37 created exactly one signature row').toBe(1);
    expect(beforeList.data).toHaveLength(1);
    const sig = beforeList.data[0];
    expect(sig.status).toBe('SIGNED');
    expect(sig.referenceNumber).toBeNull();
    expect(sig.taxInvoiceNumber).toBeTruthy();
    expect(sig.dataHash).toMatch(/^[a-f0-9]{64}$/i);

    // Re-signing the same invoice is rejected with 409 without creating a second row or changing counters.
    const resign = await page.request.post(url('tax-compliance/sign-invoice'), {
      headers: auth(),
      data: { invoiceId: x.saleInvoiceId },
    });
    expect(resign.status(), 'duplicate sign-invoice returns 409').toBe(409);

    // First outbound preparation succeeds (200) and assigns one internal reference number.
    const prepared = await send<SignatureItem>(
      page,
      'POST',
      `tax-compliance/signatures/${sig.id}/submit`,
      {},
      200,
    );
    expect(prepared.id).toBe(sig.id);
    expect(prepared.status).toBe('PREPARED');
    expect(prepared.referenceNumber).toMatch(/^LOCAL-\d{8}-[A-F0-9]{12}$/);
    expect(prepared.taxInvoiceNumber).toBe(sig.taxInvoiceNumber);
    expect(prepared.taxId).toBe(sig.taxId);
    expect(prepared.dataHash).toBe(sig.dataHash);
    expect(prepared.jwsSignature).toBe(sig.jwsSignature);

    // Retrying the same submission twice (e.g. after a transport drop) returns 409 and changes nothing.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const retry = await page.request.post(url(`tax-compliance/signatures/${sig.id}/submit`), {
        headers: auth(),
        data: {},
      });
      expect(retry.status(), `retry #${attempt} of submit returns 409`).toBe(409);
    }

    const afterList = await get<{ data: SignatureItem[]; total: number }>(
      page,
      `tax-compliance/signatures?invoiceId=${x.saleInvoiceId}`,
    );
    expect(afterList.total, 'still exactly one e-invoice signature row').toBe(1);
    expect(afterList.data).toHaveLength(1);
    const persisted = afterList.data[0];
    expect(persisted.id).toBe(sig.id);
    expect(persisted.status).toBe('PREPARED');
    expect(persisted.referenceNumber).toBe(prepared.referenceNumber);
    expect(persisted.taxInvoiceNumber).toBe(sig.taxInvoiceNumber);
    expect(persisted.taxId).toBe(sig.taxId);
    expect(persisted.dataHash).toBe(sig.dataHash);
    expect(persisted.jwsSignature).toBe(sig.jwsSignature);

    const packet = await get<{ taxId: string; signature: { jws: string } }>(
      page,
      `tax-compliance/signatures/${sig.id}/packet`,
    );
    expect(packet.taxId).toBe(sig.taxId);
    expect(packet.signature.jws).toBe(sig.jwsSignature);

    const moadianStatus = await get<{ enabled: boolean }>(page, 'tax-compliance/moadian/status');
    if (!moadianStatus.enabled) {
      const liveSubmit = await page.request.post(url(`tax-compliance/moadian/invoices/${x.saleInvoiceId}/submit`), {
        headers: auth(),
        data: {},
      });
      expect(liveSubmit.status(), 'live Moadian submit fails closed (503) when disabled').toBe(503);
      const submissions = await get<unknown[]>(page, 'tax-compliance/moadian/submissions');
      expect(submissions, 'no stray outbound queue rows created when disabled').toEqual([]);
    }

    const tbAfter = await get<{
      balanced: boolean;
      rows: Array<{ code: string; endingDebit: string | number; endingCredit: string | number }>;
      totals: { endingDebit: string | number; endingCredit: string | number };
    }>(page, `accounting/reports/trial-balance?columns=6&${q()}`);
    expect(tbAfter.balanced).toBe(true);
    expect(money(tbAfter.totals.endingDebit)).toBe(money(tbBefore.totals.endingDebit));
    expect(money(tbAfter.totals.endingCredit)).toBe(money(tbBefore.totals.endingCredit));
    expect(tbAfter.rows).toHaveLength(tbBefore.rows.length);
  });
});
