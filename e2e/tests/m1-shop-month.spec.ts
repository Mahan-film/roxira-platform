import { test, expect, fa, findSessionFile, loginAsTestTenant, SESSION_STORAGE_KEY } from '../app/fixtures';
import * as fs from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import type { Page } from '@playwright/test';
import { M1_EXPECTED_CLOSING, M1_MONTH_OPERATIONS, README_TOTALS, sumDelta } from './m1/expected-totals';
import {
  bankStatementRollForward,
  computeTotalsFromCsv,
  fifoPurchaseAmountSum,
  fifoStockTrace,
  fixtureClosingStockValue,
  fixtureOpeningBalance,
  parseFixtureInvoices,
  readCsv,
  readReadmeTotals,
  SAMPLE_COMPANY_FILES,
  sortInvoices,
  toRial,
} from './m1/fixture-data';
import { T1_GATE } from './m1/sales-cycle-expected';
import { T2_GATE } from './m1/purchase-cycle-expected';
import { apiGet, apiPost, apiPut, importFile, issueAndWait, payAndWait, persianise, rials } from './m1/import-ui';

/**
 * M1 "Shop-ready" acceptance gate (issue #116, epic E0): one month of the fictional trading company in
 * e2e/fixtures/sample-company/ (synthetic data only), from import to a balanced trial balance.
 *
 * Every gate step is its own test so the distance to M1 is visible in the report: an epic turns its steps
 * green by changing `test.fixme(` into `test(` and filling the body. Step list and owners:
 * docs/testing/M1_GATE.md.
 *
 *   npx playwright test m1-shop-month --list        # no server needed
 *   npx playwright test m1-shop-month               # self-check runs; gate steps skip without a sandbox
 *
 * Against the Gate 3 sandbox (scripts/infra/e2e/sandbox_up.sh), with a fresh tenant for the gate:
 *   bash scripts/infra/e2e/mkuser.sh m1             # prints SESSION_FILE=...
 *   set -a; source "${TMPDIR:-/tmp}/rxtest/out/app_e2e.env"; set +a
 *   E2E_BASE_URL=$APP_E2E_BASE_URL APP_E2E_SESSION_FILE_M1=<SESSION_FILE> npx playwright test m1-shop-month
 *
 * The gate writes data, so it only runs against a loopback sandbox unless M1_E2E_ALLOW_REMOTE=1.
 */

// Fixture self-check: pure file reads, no browser and no server. Keeps the expected totals honest.
test.describe('M1 gate · fixture self-check', () => {
  test('expected totals constant mirrors README.md lines 10-19', () => {
    expect(readReadmeTotals()).toEqual(README_TOTALS);
  });

  test('fixture CSV files reproduce every README total', () => {
    expect(computeTotalsFromCsv()).toEqual(README_TOTALS);
    expect(README_TOTALS.openingDebit).toBe(README_TOTALS.openingCredit);
  });

  test('bank statement rolls forward from the opening 1101 balance to its closing balance', () => {
    const roll = bankStatementRollForward();
    expect(roll.computedClosing).toBe(roll.statedClosing);
    expect(roll.statedClosing).toBe(README_TOTALS.bankClosingBalance);
  });

  test('expected month-end closing derives from README totals plus the hand-entered documents', () => {
    // The stock closing is an independent replay of the CSVs (fixtureClosingStockValue in
    // fixture-data.ts), not the README opening: opening stock + purchases («مبلغ», excl. VAT)
    // - COGS (FIFO cost of the sale lines). expected-totals may not import fixture-data back
    // (fixture-data imports it), so the assembly with the hand-entered stock operations happens here.
    const invoices = parseFixtureInvoices();
    const trace = fifoStockTrace(invoices);
    expect(trace.oversold, 'no sale may exceed the running stock at its date (shortage 0 units)').toHaveLength(0);
    expect(trace.totalOpeningValue).toBe(README_TOTALS.stockValue);
    const purchasesValue = fifoPurchaseAmountSum(invoices);
    const cogsValue = [...trace.consumedBySale.values()].reduce((acc, c) => acc + c, 0n);
    const stockOpsDelta = sumDelta('stockDelta'); // -14,900,000 (POS sale) + 14,900,000 (return): cancels out
    const replayClosing = fixtureClosingStockValue();
    // Architect-verified figures, asserted as literals.
    expect(purchasesValue).toBe(5_671_900_000n);
    expect(cogsValue).toBe(8_315_400_000n);
    expect(stockOpsDelta).toBe(0n);
    expect(replayClosing).toBe(249_383_200_000n); // 252,026,700,000 + 5,671,900,000 - 8,315,400,000
    expect(replayClosing + stockOpsDelta).toBe(M1_EXPECTED_CLOSING.stockValue);

    expect(M1_EXPECTED_CLOSING).toEqual({
      receivables: 9_396_312_500n,
      payables: 5_420_780_000n,
      stockValue: 249_383_200_000n,
      bankBalance: 2_485_000_000n,
    });
  });
});

test.describe('M1 gate · one month of «سپهر البرز نمونه»', () => {
  test.describe.configure({ mode: 'serial' });
  test.use({ sessionKind: 'm1' });

  // Runs before the test's own fixtures, so a missing session skips instead of failing in `context`.
  test.beforeEach(({ baseURL }, testInfo) => {
    testInfo.skip(
      !findSessionFile('m1', testInfo.project.name),
      'no sandbox session: set APP_E2E_SESSION_FILE_M1 (scripts/infra/e2e/mkuser.sh m1)',
    );
    const host = baseURL ? new URL(baseURL).hostname : '';
    testInfo.skip(
      !['127.0.0.1', 'localhost'].includes(host) && process.env.M1_E2E_ALLOW_REMOTE !== '1',
      `the gate writes data; refusing ${baseURL ?? 'no baseURL'} (set E2E_BASE_URL to the sandbox)`,
    );
  });

  test('01 log in as the seeded test tenant [E0]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/import');
  });

  // ---- Import the fixture files (/app/import) ----------------------------------------------------------

  test('02 import chart of accounts: 18 accounts [E5]', async ({ page }) => {
    const { header, rows } = readCsv(SAMPLE_COMPANY_FILES.chartOfAccounts);
    expect(rows).toHaveLength(18);
    const counts = await importFile(page, SAMPLE_COMPANY_FILES.chartOfAccounts, 'accounting-accounts', {
      'کد حساب': 'code',
      'نام حساب': 'name',
      'ماهیت حساب': 'accountType',
      'واحد پول': 'currency',
    });
    expect(counts).toEqual({ inserted: 18, skippedDuplicates: 0, failed: 0 });

    const types: Record<string, string> = {
      دارایی: 'ASSET',
      بدهی: 'LIABILITY',
      سرمایه: 'EQUITY',
      درآمد: 'REVENUE',
      هزینه: 'EXPENSE',
    };
    const accounts = await apiGet<Array<{ code: string; name: string; accountType: string; currency: string }>>(
      page,
      'accounting/accounts',
    );
    expect(accounts, 'exactly the 18 file accounts, no seeded default chart mixed in').toHaveLength(18);
    for (const row of rows) {
      const code = row[header.indexOf('کد حساب')];
      const account = accounts.find((a) => a.code === code);
      expect(account, `account ${code}`).toBeDefined();
      expect(account!.name).toBe(row[header.indexOf('نام حساب')]);
      expect(account!.accountType).toBe(types[row[header.indexOf('ماهیت حساب')]]);
      expect(account!.currency).toBe('IRR');
    }
    for (const code of ['1101', '1201', '1301', '2101']) expect(accounts.map((a) => a.code)).toContain(code);

    // The chart page lists the same 18 accounts.
    await loginAsTestTenant(page, '/app/accounting/chart');
    const tree = page.locator('[data-slot="card"]').filter({ hasText: 'سرفصل حساب‌ها' });
    await expect(tree.locator('tbody tr')).toHaveCount(18);
  });

  test('03 import customers and suppliers: 48 unique parties, 2 duplicates dropped [E5]', async ({ page }) => {
    const { header, rows } = readCsv(SAMPLE_COMPANY_FILES.parties);
    const cell = (row: string[], column: string) => row[header.indexOf(column)];
    const codes = rows.map((r) => cell(r, 'کد طرف حساب'));
    expect(rows).toHaveLength(50);
    expect(new Set(codes).size).toBe(48); // the file: 30 customers + 20 suppliers, 2 rows repeated

    // The distinct parties by code (first row wins) and their roles, computed from the file.
    const distinct = new Map<string, string[]>();
    for (const row of rows) if (!distinct.has(cell(row, 'کد طرف حساب'))) distinct.set(cell(row, 'کد طرف حساب'), row);
    const roleOf = (row: string[]) => {
      const text = cell(row, 'نقش').replace(/\u200c/g, ' ');
      if (text === 'مشتری') return 'customer';
      if (text === 'تأمین کننده') return 'supplier';
      throw new Error(`unexpected role «${text}» in the fixture`);
    };
    const expectedRoles = { customer: 0, supplier: 0 };
    for (const row of distinct.values()) expectedRoles[roleOf(row) as 'customer' | 'supplier'] += 1;
    expect(expectedRoles).toEqual({ customer: 29, supplier: 19 }); // 30 + 20 minus the two repeated rows

    const counts = await importFile(page, SAMPLE_COMPANY_FILES.parties, 'parties', {
      'کد طرف حساب': 'code',
      'نقش': 'role',
      'نام و نام خانوادگی': 'name',
      'شرکت': null, // the party master has no company column (follow-up)
      'رایانامه': 'email',
      'تلفن': 'phone',
      'شناسه ملی / کد اقتصادی آزمایشی': 'nationalId',
      'مرحله فروش': null, // a CRM pipeline field, not a party field
      'ارزش برآوردی (ریال)': null, // a CRM pipeline field
      'توضیحات': null,
    });
    expect(counts).toEqual({ inserted: 48, skippedDuplicates: 2, failed: 0 });

    const parties = await apiGet<{
      total: number;
      data: Array<{ code: string; name: string; role: string; nationalId: string | null; phone: string | null; email: string | null; active: boolean }>;
    }>(page, 'parties?limit=200');
    expect(parties.total).toBe(48);
    expect(parties.data.map((p) => p.code).sort()).toEqual([...distinct.keys()].sort());
    // The file mixes Persian (۰-۹) and Arabic-Indic (٠-٩) digits; the importer stores ASCII digits.
    const ascii = (text: string) =>
      text.replace(/[۰-۹٠-٩]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'.indexOf(d) % 10));
    for (const [code, row] of distinct) {
      const party = parties.data.find((p) => p.code === code);
      expect(party, `party ${code}`).toBeDefined();
      expect(party!.role, `role of ${code}`).toBe(roleOf(row));
      expect(party!.nationalId, `national id of ${code}`).toBe(ascii(cell(row, 'شناسه ملی / کد اقتصادی آزمایشی')));
      expect(party!.name, `name of ${code}`).toBe(persianise(cell(row, 'نام و نام خانوادگی')));
      expect(party!.phone, `phone of ${code}`).toBe(ascii(cell(row, 'تلفن')));
      expect(party!.email, `email of ${code}`).toBe(cell(row, 'رایانامه'));
      expect(party!.active).toBe(true);
      expect(`${party!.name}`, 'Arabic ي/ك normalised').not.toMatch(/[يك]/);
    }
    expect(parties.data.filter((p) => p.role === 'customer')).toHaveLength(expectedRoles.customer);
    expect(parties.data.filter((p) => p.role === 'supplier')).toHaveLength(expectedRoles.supplier);
    expect(parties.data.filter((p) => p.code.startsWith('CUST-'))).toHaveLength(29);
    expect(parties.data.filter((p) => p.code.startsWith('SUPP-'))).toHaveLength(19);
  });

  // Items carry unit cost into FIFO layers (#470); the import posts no voucher, 1301 comes from step 05.
  test('04 import items: 300 items with stock and unit cost [E5]', async ({ page }) => {
    const { header, rows } = readCsv(SAMPLE_COMPANY_FILES.items);
    expect(rows).toHaveLength(300);

    // Compute expectedValue = sum over rows of BigInt(quantity) * BigInt(unit cost)
    const expectedValue = rows.reduce((acc, row) => {
      const quantity = toRial(row[header.indexOf('موجودی')]); // cells may hold Persian digits
      const unitCost = toRial(row[header.indexOf('بهای واحد (ریال)')]);
      return acc + (quantity * unitCost);
    }, 0n);
    expect(expectedValue).toBe(README_TOTALS.stockValue);

    // Import the items file
    const counts = await importFile(page, SAMPLE_COMPANY_FILES.items, 'inventory-items', {
      'کد کالا': 'sku',
      'بارکد': 'barcode',
      'نام کالا': 'name',
      'موجودی': 'quantity',
      'حداقل موجودی': 'minQuantity',
      'بهای واحد (ریال)': 'unitCost',
      'ارزش موجودی (ریال)': null, // Derived from quantity x cost, so ignored
      'شماره دسته': 'batchNumber'
    });
    expect(counts).toEqual({ inserted: 300, skippedDuplicates: 0, failed: 0 });

    // API checks
    const valuation = await apiGet<{ itemCount: number; totalInventoryValue: number | string; totalOpenBatches: number; rows: unknown[] }>(page, 'inventory/valuation');
    expect(valuation.itemCount).toBe(300);
    expect(rials(valuation.totalInventoryValue)).toBe(README_TOTALS.stockValue);
    expect(valuation.totalOpenBatches).toBe(300);

    // Check inventory items
    const firstSku = rows[0][header.indexOf('کد کالا')];
    const itemsPage1 = await apiGet<{ total: number; data: Array<{ sku: string; quantity: number }> }>(page, 'inventory/items?limit=100&page=1');
    const itemsPage2 = await apiGet<{ total: number; data: Array<{ sku: string; quantity: number }> }>(page, 'inventory/items?limit=100&page=2');
    const itemsPage3 = await apiGet<{ total: number; data: Array<{ sku: string; quantity: number }> }>(page, 'inventory/items?limit=100&page=3');

    const allItems = [...itemsPage1.data, ...itemsPage2.data, ...itemsPage3.data];
    expect(allItems.length).toBe(300);
    expect(itemsPage1.total).toBe(300);

    // Verify each item's quantity matches the CSV
    for (const row of rows) {
      const sku = row[header.indexOf('کد کالا')];
      const csvQuantity = Number(toRial(row[header.indexOf('موجودی')]));
      const item = allItems.find((i) => i.sku === sku);
      expect(item, `Item ${sku} should exist`).toBeDefined();
      expect(item!.quantity, `Quantity for ${sku} should match`).toBe(csvQuantity);
    }

    // No journal entry was posted by the item import
    const journalEntries = await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10');
    expect(journalEntries.total).toBe(0);

    // UI checks
    await loginAsTestTenant(page, '/app/inventory');
    await expect(page.getByText(`${fa(300)} کالا`).first()).toBeVisible();
    await expect(page.getByText(`${fa(Number(README_TOTALS.stockValue))} ریال`).first()).toBeVisible();
    // The list is paged (50 per page, ordered by name), so find the first CSV item through the search box.
    await page.getByLabel('جست‌وجوی کالا').fill(firstSku);
    await expect(page.getByRole('cell', { name: firstSku, exact: true })).toBeVisible();
  });

  test('05 import opening balances: one balanced opening voucher [E5]', async ({ page }) => {
    const { rows } = readCsv(SAMPLE_COMPANY_FILES.openingBalances);
    expect(rows).toHaveLength(14);
    const counts = await importFile(page, SAMPLE_COMPANY_FILES.openingBalances, 'accounting-opening-balances', {
      'کد حساب': 'accountCode',
      'بدهکار (ریال)': 'debit',
      'بستانکار (ریال)': 'credit',
      'تاریخ': 'date',
      'شرح': 'description',
    });
    expect(counts).toEqual({ inserted: 14, skippedDuplicates: 0, failed: 0 });

    const entries = await apiGet<{
      total: number;
      data: Array<{ totalDebit: number | string; totalCredit: number | string; lines: unknown[] }>;
    }>(page, 'accounting/journal-entries?limit=10');
    expect(entries.total, 'one opening voucher').toBe(1);
    const [voucher] = entries.data;
    expect(voucher.lines).toHaveLength(14);
    expect(rials(voucher.totalDebit)).toBe(README_TOTALS.openingDebit);
    expect(rials(voucher.totalCredit)).toBe(README_TOTALS.openingCredit);

    const accounts = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const balanceOf = (code: string) => rials(accounts.find((a) => a.code === code)!.balance);
    expect(balanceOf('1201')).toBe(README_TOTALS.receivablesOpening);
    expect(balanceOf('2101')).toBe(-README_TOTALS.payablesOpening); // debit-positive: a payable is a credit

    await loginAsTestTenant(page, '/app/accounting/vouchers');
    const row = page.locator('tr').filter({ hasText: 'مانده‌های افتتاحیه' }).first();
    await expect(row).toContainText(fa(Number(README_TOTALS.openingDebit)));
  });

  test('06 import invoices: 238 distinct invoices (143 sales + 95 purchases), repeated rows counted once [E5]', async ({ page }) => {
    const { header, rows } = readCsv(SAMPLE_COMPANY_FILES.invoices);
    const west = (t: string) =>
      t.replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
    const cell = (row: string[], column: string) => west(row[header.indexOf(column)].trim());
    const numbers = rows.map((r) => cell(r, 'شماره صورتحساب'));
    expect(rows).toHaveLength(360);
    expect(new Set(numbers).size).toBe(238); // README: 360 rows, 2 exact repeats of INV-S-1403-0001 / INV-P-1403-0001
    expect(rows.filter((r) => cell(r, 'کد طرف حساب') === '')).toHaveLength(6); // walk-in rows

    const counts = await importFile(page, SAMPLE_COMPANY_FILES.invoices, 'sales-invoices', {
      'شماره صورتحساب': 'number',
      'نوع صورتحساب': 'type',
      'تاریخ': 'date',
      'کد طرف حساب': 'partyCode',
      'نام طرف حساب': null, // the party comes from the master by code
      'کد کالا': 'itemCode',
      'تعداد': 'quantity',
      'بهای واحد (ریال)': 'unitPrice',
      'مبلغ': 'amount',
      'مالیات ارزش افزوده': 'vat',
      'جمع نهایی (ریال)': 'totalRial',
      'ارز': 'currency',
      'نرخ تسعیر': 'fxRate',
      'وضعیت تسویه': null, // import creates drafts; posting and settlement come in later steps
    });
    expect(counts).toMatchObject({ skippedDuplicates: 2, failed: 0 }); // 358 line rows become 238 invoices

    type Invoice = {
      taxInvoiceNumber: string;
      direction: string;
      status: string;
      items: unknown[];
      buyerInfo?: { name?: string };
    };
    const all: Invoice[] = [];
    for (let page_ = 1; page_ <= 3; page_ += 1) {
      all.push(...(await apiGet<{ data: Invoice[] }>(page, `invoicing?limit=100&page=${page_}`)).data);
    }
    expect(all).toHaveLength(238);
    expect(all.filter((i) => i.direction === 'SALE')).toHaveLength(143);
    expect(all.filter((i) => i.direction === 'PURCHASE')).toHaveLength(95);
    expect(new Set(all.map((i) => i.status))).toEqual(new Set(['DRAFT'])); // not posted: steps 07 and 08 post them

    // A multi-line invoice keeps every distinct line; the repeated row is not a second line.
    const linesOf = (n: string) => new Set(rows.filter((r) => cell(r, 'شماره صورتحساب') === n).map((r) => r.join('|'))).size;
    const multi = [...new Set(numbers)].find((n) => linesOf(n) > 1)!;
    expect(all.find((i) => i.taxInvoiceNumber === multi)!.items).toHaveLength(linesOf(multi));
    expect(all.find((i) => i.taxInvoiceNumber === 'INV-S-1403-0001')!.items).toHaveLength(1);

    // Blank-party rows are walk-in sales, not a placeholder party.
    const walkIns = new Set(rows.filter((r) => cell(r, 'کد طرف حساب') === '').map((r) => cell(r, 'شماره صورتحساب')));
    for (const n of walkIns) expect(all.find((i) => i.taxInvoiceNumber === n)!.buyerInfo?.name).toBe('مشتری گذری');
    expect(all.some((i) => i.buyerInfo?.name?.startsWith('طرف حساب'))).toBe(false);
    // Receivable/payable closing totals are proved at steps 13 and 14, after posting.
  });

  // ---- Post the month ----------------------------------------------------------------------------------

  // The invoice fields steps 07 and 08 need from the list and by-id endpoints.
  type ListedInvoice = {
    id: string;
    taxInvoiceNumber: string;
    direction: string;
    status: string;
    journalEntryId: number | null;
    postingError: string | null;
    finalPayable: number;
  };
  const listInvoices = async (page: Page): Promise<ListedInvoice[]> => {
    const all: ListedInvoice[] = [];
    for (let page_ = 1; page_ <= 3; page_ += 1) {
      all.push(...(await apiGet<{ data: ListedInvoice[] }>(page, `invoicing?limit=100&page=${page_}`)).data);
    }
    expect(all, 'every imported invoice is listed').toHaveLength(238);
    return all;
  };
  const sessionToken = async (page: Page): Promise<string> => {
    const token = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { accessToken?: string }).accessToken : undefined;
    }, SESSION_STORAGE_KEY);
    expect(token, 'the test session is in localStorage').toBeTruthy();
    return token as string;
  };
  /** One account's balance from `accounting/accounts` (debit-positive). */
  const balanceOf = (accounts: Array<{ code: string; balance: number | string }>, code: string): bigint =>
    rials(accounts.find((a) => a.code === code)!.balance);

  // The invoice fields the POS-sale and return steps read back by id (a subset of InvoiceResponseDto).
  type PostedInvoice = {
    id: string;
    taxInvoiceNumber: string;
    direction: string;
    subject: number;
    status: string;
    relatedInvoiceId: string | null;
    finalPayable: number;
    journalEntryId: number | null;
    paidJournalEntryId: number | null;
    postingError: string | null;
  };
  /** Polls GET invoicing/:id until the asynchronous posting finishes (issue voucher, plus settlement when asked). */
  const waitForInvoice = async (
    page: Page,
    invoiceId: string,
    options: { paid?: boolean } = {},
  ): Promise<PostedInvoice> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const invoice = await apiGet<PostedInvoice>(page, `invoicing/${invoiceId}`);
      if (invoice.postingError !== null) {
        throw new Error(`invoice ${invoiceId}: posting failed: ${invoice.postingError}`);
      }
      if (invoice.journalEntryId !== null && (!options.paid || invoice.paidJournalEntryId !== null)) {
        return invoice;
      }
      if (Date.now() > deadline) {
        throw new Error(`invoice ${invoiceId}: no voucher and no error 30 s after the request`);
      }
      await page.waitForTimeout(500);
    }
  };
  /** The id of the first invoice with this number; the list grows through the gate, so no total is asserted. */
  const findInvoiceIdByNumber = async (page: Page, number: string): Promise<string> => {
    for (let page_ = 1; page_ <= 5; page_ += 1) {
      const listed = await apiGet<{ data: Array<{ id: string; taxInvoiceNumber: string }> }>(
        page,
        `invoicing?limit=100&page=${page_}`,
      );
      const found = listed.data.find((i) => i.taxInvoiceNumber === number);
      if (found) return found.id;
      if (listed.data.length < 100) break;
    }
    throw new Error(`invoice ${number} is not in the list`);
  };
  type VoucherLine = { accountCode: string; description?: string; debit: number | string; credit: number | string };
  /** One voucher by id; fails unless it is balanced, and returns it with every line. */
  const journalVoucher = async (
    page: Page,
    entryId: number,
  ): Promise<{ lines: VoucherLine[]; totalDebit: number | string; totalCredit: number | string }> => {
    const voucher = await apiGet<{
      lines: VoucherLine[];
      totalDebit: number | string;
      totalCredit: number | string;
    }>(page, `accounting/journal-entries/${entryId}`);
    expect(rials(voucher.totalDebit), `voucher ${entryId} is balanced`).toBe(rials(voucher.totalCredit));
    return voucher;
  };
  const voucherLineText = (voucher: { lines: VoucherLine[] }): string =>
    voucher.lines.map((l) => `${l.accountCode} debit ${l.debit} credit ${l.credit}`).join('; ');
  const debitOf = (lines: VoucherLine[], code: string): bigint =>
    lines.filter((l) => l.accountCode === code).reduce((acc, l) => acc + rials(l.debit), 0n);
  const creditOf = (lines: VoucherLine[], code: string): bigint =>
    lines.filter((l) => l.accountCode === code).reduce((acc, l) => acc + rials(l.credit), 0n);

  test('07 post purchase invoices: stock in, payables up [E2]', async ({ page }) => {
    test.setTimeout(1_800_000); // the API allows 100 requests/min per IP: ~600 calls take minutes
    await loginAsTestTenant(page, '/app/invoicing');

    // The fixture treats cash as petty cash 1102; the bank 1101 only moves through the statement
    // (step 12). Name matching alone picks the bank («بانک») for the 'cash' role, so pin the tenant
    // mapping — it wins over name matching (mergeRoleAccounts in invoicing/services/invoice-voucher.ts).
    const cashDocTypes = [
      'invoice.purchase.settle',
      'invoice.purchase.settle_card_first',
      'invoice.sale.settle',
      'invoice.sale.settle_card_first',
    ] as const;
    for (const docType of cashDocTypes) {
      const status = await apiPut(page, `posting-rules/${docType}/roles/cash`, { accountCode: '1102' });
      expect(status, `PUT posting-rules ${docType} cash -> 1102`).toBe(204);
    }
    const postingTemplates = await apiGet<
      Array<{ docType: string; roles: Array<{ role: string; accountCode: string | null; source: string }> }>
    >(page, 'posting-rules');
    for (const docType of cashDocTypes) {
      const cash = postingTemplates.find((t) => t.docType === docType)?.roles.find((r) => r.role === 'cash');
      expect(cash, `${docType} lists a cash role`).toBeDefined();
      expect(cash!.accountCode, `${docType} cash account`).toBe('1102');
      expect(cash!.source, `${docType} cash mapping must win over the default`).not.toBe('default');
    }
    test.info().annotations.push({
      type: 'posting-rules',
      description: `cash -> 1102 pinned (source != default) for ${cashDocTypes.join(', ')}`,
    });

    // No receivable mapping: the resolver must pick trade receivables 1201 by itself, not notes 1110 (#504).

    // Fixture-derived expectations (independent of any product output).
    const invoices = parseFixtureInvoices();
    const purchases = sortInvoices(invoices.filter((i) => i.direction === 'PURCHASE'));
    expect(purchases).toHaveLength(95);
    const unpaidPurchases = purchases.filter((i) => !i.settled).reduce((acc, i) => acc + i.totalInclVat, 0n);
    const settled = purchases.filter((i) => i.settled);
    const settledPurchases = settled.reduce((acc, i) => acc + i.totalInclVat, 0n);
    const allPurchases = purchases.reduce((acc, i) => acc + i.totalInclVat, 0n);
    // Hand-computed from the fixture, asserted as literals as a cross-check of the parsing above.
    expect(unpaidPurchases).toBe(4_300_780_000n);
    expect(settledPurchases).toBe(1_938_310_000n);
    expect(allPurchases).toBe(6_239_090_000n);
    // README tie-out: the README closing payables counts UNPAID purchases only. The settled remainder
    // (1,938,310,000) is paid at the END of this step — 07 posts every imported invoice, then settles
    // the «تسویه‌شده» ones, so 2101 lands exactly on the README closing. Leaving the settled ones as
    // drafts would hide documents from the ledger and the stock register.
    expect(README_TOTALS.payablesOpening + unpaidPurchases).toBe(README_TOTALS.payablesClosingUnique);
    // Stock in: every purchase line excl. VAT («مبلغ»).
    const purchaseAmountSum = purchases.reduce((acc, i) => acc + i.lines.reduce((a, l) => a + l.amount, 0n), 0n);
    // Input VAT per invoice = total incl. VAT - its lines excl. VAT, summed over the 95.
    const purchaseVatSum = purchases.reduce(
      (acc, i) => acc + i.totalInclVat - i.lines.reduce((a, l) => a + l.amount, 0n),
      0n,
    );

    // The drafts this step is about to post: exactly 95, all DRAFT.
    const before = await listInvoices(page);
    const draftPurchases = before.filter((i) => i.direction === 'PURCHASE');
    expect(draftPurchases).toHaveLength(95);
    expect(draftPurchases.filter((i) => i.status === 'DRAFT')).toHaveLength(95);

    // Posting must use the chart imported in step 02 and never create accounts: the code set is exactly
    // the 18 codes of chart-of-accounts.csv.
    const chart = readCsv(SAMPLE_COMPANY_FILES.chartOfAccounts);
    const fileCodes = chart.rows.map((r) => r[chart.header.indexOf('کد حساب')]);
    const accountsBefore = await apiGet<Array<{ code: string; name?: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(
      new Set(accountsBefore.map((a) => a.code)),
      'accounts before posting are exactly the 18 imported in step 02',
    ).toEqual(new Set(fileCodes));
    const vouchersBefore = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;

    // Issue strictly one at a time (date ascending, ties by number) so FIFO order holds.
    const idByNumber = new Map(before.map((i) => [i.taxInvoiceNumber, i.id]));
    let firstPosted: { invoice: (typeof purchases)[number]; entryId: number; finalPayable: bigint } | null = null;
    for (const invoice of purchases) {
      const issued = await issueAndWait(page, idByNumber.get(invoice.number)!, invoice.number);
      if (!firstPosted && issued.journalEntryId !== null) {
        firstPosted = { invoice, entryId: issued.journalEntryId, finalPayable: rials(issued.finalPayable) };
      }
    }

    // After: every purchase is ISSUED with a voucher and no error; no purchase draft remains.
    const after = await listInvoices(page);
    const issuedPurchases = after.filter((i) => i.direction === 'PURCHASE');
    expect(issuedPurchases).toHaveLength(95);
    for (const invoice of purchases) {
      const posted = issuedPurchases.find((i) => i.taxInvoiceNumber === invoice.number)!;
      expect(posted.status, invoice.number).toBe('ISSUED');
      expect(posted.postingError, invoice.number).toBeNull();
      expect(posted.journalEntryId, invoice.number).not.toBeNull();
    }

    // One issue voucher per invoice, computed from the CSV (95 issues + the settlements paid below):
    // stock, purchases and input VAT post on the same issue voucher, so no extra voucher is expected.
    // A different real delta fails here with the numbers in the message.
    const vouchersAfterIssue = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;
    test.info().annotations.push({
      type: 'vouchers',
      description: `issuing ${purchases.length} purchase invoices moved the voucher count from ${vouchersBefore} to ${vouchersAfterIssue} (delta ${vouchersAfterIssue - vouchersBefore})`,
    });
    expect(
      vouchersAfterIssue - vouchersBefore,
      `one issue voucher per purchase invoice: ${purchases.length} invoices issued, real delta ${vouchersAfterIssue - vouchersBefore}`,
    ).toBe(purchases.length);

    // 2101 (credit-positive, hence -balance as step 05 does) measured right after issuing, before any
    // settlement: payables opening + every unique purchase incl. VAT = 7,359,090,000. The settled
    // 1,938,310,000 comes back off below, landing 2101 on the README closing at the end of this step.
    const accountsAfterIssue = await apiGet<Array<{ code: string; name?: string; balance: number | string }>>(page, 'accounting/accounts');
    // Every purchase line is stock (stock == net, the purchases row is zero), so no purchases account 5201
    // is created (#497 a). 1401 exists in the chart as «پیش‌پرداخت خرید و اجاره», so input VAT gets its own
    // new account under the next free code, 1402 (#504). Assert the EXACT real set, code and name.
    const createdAfterIssue = accountsAfterIssue
      .filter((a) => !fileCodes.includes(a.code))
      .map((a) => ({ code: a.code, name: a.name ?? '' }))
      .sort((a, b) => a.code.localeCompare(b.code));
    expect(createdAfterIssue, 'the issue phase creates only the input-VAT account 1402').toEqual([
      { code: '1402', name: 'مالیات بر ارزش افزوده خرید (اعتبار مالیاتی)' },
    ]);
    const balanceAfterIssue = (code: string) => balanceOf(accountsAfterIssue, code);
    const balanceBeforeIssue = (code: string) => balanceOf(accountsBefore, code);
    const payableAfterIssue = -balanceAfterIssue('2101');
    expect(payableAfterIssue).toBe(7_359_090_000n);
    expect(payableAfterIssue).toBe(README_TOTALS.payablesOpening + allPurchases);
    // Hand-computed deltas after the issue phase (balances are debit-positive).
    expect(balanceAfterIssue('1301') - balanceBeforeIssue('1301'), 'stock in = purchase lines excl. VAT').toBe(
      purchaseAmountSum,
    );
    expect(
      -(balanceAfterIssue('2101') - balanceBeforeIssue('2101')),
      'payables up by every purchase incl. VAT (credit)',
    ).toBe(allPurchases);
    expect(accountsAfterIssue.some((a) => a.code === '5201'), 'no purchases account: no line uses it').toBe(false);
    test.info().annotations.push({
      type: 'account-created',
      description: '1402 مالیات بر ارزش افزوده خرید (اعتبار مالیاتی) created for input VAT; 5201 not created',
    });

    // Stock in: 1301 value = opening stock (README) + every purchase line excl. VAT.
    const valuation = await apiGet<{ totalInventoryValue: number | string; rows: Array<{ sku: string; quantity: number; fifoValue: number | string }> }>(
      page,
      'inventory/valuation',
    );
    expect(rials(valuation.totalInventoryValue)).toBe(README_TOTALS.stockValue + purchaseAmountSum);

    // Sampled items: ITM-1001 and one item of a multi-line purchase — quantity and FIFO value.
    const itemsCsv = readCsv(SAMPLE_COMPANY_FILES.items);
    const iSku = itemsCsv.header.indexOf('کد کالا');
    const iQty = itemsCsv.header.indexOf('موجودی');
    const iCost = itemsCsv.header.indexOf('بهای واحد (ریال)');
    const openingOf = (sku: string) => {
      const row = itemsCsv.rows.find((r) => r[iSku] === sku)!;
      return { quantity: toRial(row[iQty]), unitCost: toRial(row[iCost]) };
    };
    const itemQuantity = async (sku: string) => {
      const items: Array<{ sku: string; quantity: number }> = [];
      for (let page_ = 1; page_ <= 3; page_ += 1) {
        items.push(...(await apiGet<{ data: Array<{ sku: string; quantity: number }> }>(page, `inventory/items?limit=100&page=${page_}`)).data);
      }
      const item = items.find((i) => i.sku === sku);
      expect(item, `item ${sku} is listed`).toBeDefined();
      return item!.quantity;
    };
    const multi = purchases.find((i) => i.lines.length > 1)!;
    const samples = ['ITM-1001', multi.lines[0].itemCode];
    for (const sku of samples) {
      const opening = openingOf(sku);
      const lines = purchases.flatMap((i) => i.lines).filter((l) => l.itemCode === sku);
      const expectedQuantity = opening.quantity + lines.reduce((acc, l) => acc + BigInt(l.quantity), 0n);
      const expectedValue = opening.quantity * opening.unitCost + lines.reduce((acc, l) => acc + l.amount, 0n);
      expect(BigInt(await itemQuantity(sku)), `quantity of ${sku} after the purchases`).toBe(expectedQuantity);
      // The valuation endpoint reports a per-item fifoValue row, so the value is asserted too.
      const row = valuation.rows.find((r) => r.sku === sku)!;
      expect(rials(row.fifoValue), `FIFO value of ${sku} after the purchases`).toBe(expectedValue);
    }

    // The first posted voucher: purchases credit 2101 (payables) with the invoice's final payable,
    // and the voucher is balanced. Every line's account code is attached as evidence.
    expect(firstPosted, 'at least one purchase posted').not.toBeNull();
    const voucher = await apiGet<{
      lines: Array<{ accountCode: string; description?: string; debit: number | string; credit: number | string }>;
      totalDebit: number | string;
      totalCredit: number | string;
    }>(page, `accounting/journal-entries/${firstPosted!.entryId}`);
    test.info().annotations.push({
      type: 'voucher',
      description: `${firstPosted!.invoice.number}: ${voucher.lines
        .map((l) => `${l.accountCode} debit ${l.debit} credit ${l.credit}`)
        .join('; ')}`,
    });
    expect(rials(voucher.totalDebit), 'the purchase voucher is balanced').toBe(rials(voucher.totalCredit));
    const payableLine = voucher.lines.find((l) => l.accountCode === '2101');
    expect(payableLine, 'the purchase voucher credits 2101').toBeDefined();
    expect(rials(payableLine!.credit), `credit of 2101 in ${firstPosted!.invoice.number}`).toBe(firstPosted!.finalPayable);

    // Input VAT: the account the product actually uses on the «مالیات بر ارزش افزوده خرید» line,
    // read from the voucher rather than assumed; its whole-step delta is the fixture purchase VAT.
    const inputVatLine = voucher.lines.find((l) => l.description === 'مالیات بر ارزش افزوده خرید');
    expect(inputVatLine, 'the purchase voucher has the input-VAT line').toBeDefined();
    const inputVatCode = inputVatLine!.accountCode;
    const inputVatName = accountsAfterIssue.find((a) => a.code === inputVatCode)?.name ?? '';
    test.info().annotations.push({
      type: 'input-vat',
      description: `input VAT account ${inputVatCode} ${inputVatName}`,
    });
    expect(inputVatCode, 'input VAT lands on the new account 1402, not on prepayments 1401').toBe('1402');
    expect(
      // 1402 did not exist before the issue phase: it starts at 0.
      balanceAfterIssue(inputVatCode) - (accountsBefore.some((b) => b.code === inputVatCode) ? balanceBeforeIssue(inputVatCode) : 0n),
      `input VAT ${inputVatCode} up by the purchase VAT`,
    ).toBe(purchaseVatSum);
    // Hand-computed from invoices.csv (sum of total incl. VAT minus lines for the 95 purchases): 567,190,000.
    expect(purchaseVatSum).toBe(567_190_000n);
    expect(balanceAfterIssue('1401'), '1401 prepayments stays at its opening').toBe(balanceBeforeIssue('1401'));

    // ---- Settle the «تسویه‌شده» purchases through the user's status path -----------------------------
    // payAndWait mirrors the invoicing page's pay button (PATCH invoicing/:id/pay), one invoice at a
    // time, in the same date order as the issues.
    expect(settled, 'the fixture marks settled purchases to pay').not.toHaveLength(0);
    const paidEntryByNumber = new Map<string, number>();
    for (const invoice of settled) {
      const paid = await payAndWait(page, idByNumber.get(invoice.number)!, invoice.number);
      paidEntryByNumber.set(invoice.number, paid.paidJournalEntryId!);
    }
    const afterPaying = await listInvoices(page);
    for (const invoice of settled) {
      expect(afterPaying.find((i) => i.taxInvoiceNumber === invoice.number)!.status, invoice.number).toBe('PAID');
    }

    // Voucher delta after settling, computed from the CSV: one issue voucher per invoice + one
    // settlement voucher per settled invoice (95 + 72 here). A different real delta fails with the
    // real numbers in the message.
    const vouchersAtEnd = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;
    test.info().annotations.push({
      type: 'vouchers',
      description: `paying ${settled.length} settled purchases moved the voucher count to ${vouchersAtEnd} (total delta ${vouchersAtEnd - vouchersBefore} = ${purchases.length} issues + ${settled.length} settlements)`,
    });
    expect(
      vouchersAtEnd - vouchersBefore,
      `one issue voucher per purchase invoice plus one settlement voucher per settled purchase: ${purchases.length} + ${settled.length} expected, real delta ${vouchersAtEnd - vouchersBefore}`,
    ).toBe(purchases.length + settled.length);

    // Fetch EVERY settlement voucher: balanced, and never touching the bank 1101 — the README bank
    // closing is the reconciled statement balance, moved only by the statement itself (step 12), so
    // the counter side must be the pinned petty cash 1102, not 1101.
    const settlementVouchers: Array<{
      number: string;
      lines: Array<{ accountCode: string; debit: number | string; credit: number | string }>;
    }> = [];
    for (const invoice of settled) {
      const settleVoucher = await apiGet<{
        lines: Array<{ accountCode: string; debit: number | string; credit: number | string }>;
        totalDebit: number | string;
        totalCredit: number | string;
      }>(page, `accounting/journal-entries/${paidEntryByNumber.get(invoice.number)!}`);
      settlementVouchers.push({ number: invoice.number, lines: settleVoucher.lines });
      expect(rials(settleVoucher.totalDebit), `settlement voucher of ${invoice.number} is balanced`).toBe(
        rials(settleVoucher.totalCredit),
      );
      expect(
        settleVoucher.lines.filter((l) => l.accountCode === '1101'),
        `settlement of ${invoice.number} must not touch the bank 1101`,
      ).toHaveLength(0);
      // The counter side is the pinned petty-cash account 1102, credited with exactly the settled amount.
      const cashLine = settleVoucher.lines.find((l) => l.accountCode === '1102');
      expect(cashLine, `settlement of ${invoice.number} has a 1102 line`).toBeDefined();
      expect(rials(cashLine!.credit), `1102 credited by ${invoice.number}`).toBe(invoice.totalInclVat);
      expect(rials(cashLine!.debit), `1102 not debited by ${invoice.number}`).toBe(0n);
    }

    // Evidence for the first settled invoice (date order): its settlement voucher, every line
    // annotated, clearing 2101 with exactly the invoice amount.
    const firstSettled = settled[0];
    const firstSettlement = settlementVouchers[0]!;
    test.info().annotations.push({
      type: 'voucher',
      description: `settlement of ${firstSettled.number}: ${firstSettlement.lines
        .map((l) => `${l.accountCode} debit ${l.debit} credit ${l.credit}`)
        .join('; ')}`,
    });
    const cleared = firstSettlement.lines.find((l) => l.accountCode === '2101');
    expect(cleared, `the settlement voucher of ${firstSettled.number} debits 2101`).toBeDefined();
    expect(rials(cleared!.debit), `2101 cleared by ${firstSettled.number}`).toBe(firstSettled.totalInclVat);
    // Which account is the counter side? The pinned petty cash 1102 (never the bank 1101).
    const counterAccounts = new Set(
      settlementVouchers.flatMap((v) => v.lines.map((l) => l.accountCode).filter((code) => code !== '2101')),
    );
    const cashName = accountsAfterIssue.find((a) => a.code === '1102')?.name ?? '';
    test.info().annotations.push({
      type: 'voucher',
      description: `${settlementVouchers.length} settlement vouchers clear 2101 and credit the counter account 1102 ${cashName}; counter-side codes: ${[...counterAccounts].join(', ')}`,
    });

    // End of step 07: 2101 = the README closing payables, exactly — 7,359,090,000 issued minus the
    // settled 1,938,310,000 paid.
    const accountsAtEnd = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const payableAtEnd = -rials(accountsAtEnd.find((a) => a.code === '2101')!.balance);
    expect(payableAtEnd).toBe(README_TOTALS.payablesClosingUnique);
    expect(payableAtEnd).toBe(5_420_780_000n);
    expect(payableAtEnd).toBe(payableAfterIssue - settledPurchases);
  });

  test('08 post sales invoices: stock out, receivables up [E1]', async ({ page }) => {
    test.setTimeout(1_800_000); // the API allows 100 requests/min per IP: ~600 calls take minutes
    await loginAsTestTenant(page, '/app/invoicing');

    // Fixture-derived expectations, including an independent FIFO replay over opening stock,
    // purchases and sales (a sale beyond the running stock moves no stock — its posting fails whole).
    const invoices = parseFixtureInvoices();
    const sales = sortInvoices(invoices.filter((i) => i.direction === 'SALE'));
    expect(sales).toHaveLength(143);
    const unpaidSales = sales.filter((i) => !i.settled).reduce((acc, i) => acc + i.totalInclVat, 0n);
    const settled = sales.filter((i) => i.settled);
    const settledSales = settled.reduce((acc, i) => acc + i.totalInclVat, 0n);
    const allSales = sales.reduce((acc, i) => acc + i.totalInclVat, 0n);
    // Revenue excl. VAT (sum of the sale lines' «مبلغ») and output VAT per invoice (total - lines).
    const saleLineSum = sales.reduce((acc, i) => acc + i.lines.reduce((a, l) => a + l.amount, 0n), 0n);
    const saleVatSum = sales.reduce(
      (acc, i) => acc + i.totalInclVat - i.lines.reduce((a, l) => a + l.amount, 0n),
      0n,
    );
    const purchaseVatSum = invoices
      .filter((i) => i.direction === 'PURCHASE')
      .reduce((acc, i) => acc + i.totalInclVat - i.lines.reduce((a, l) => a + l.amount, 0n), 0n);
    const settledPurchases = invoices
      .filter((i) => i.direction === 'PURCHASE' && i.settled)
      .reduce((acc, i) => acc + i.totalInclVat, 0n);
    // Hand-computed from the fixture, asserted as literals as a cross-check of the parsing above.
    expect(unpaidSales).toBe(7_613_512_500n);
    expect(settledSales).toBe(3_820_162_500n);
    expect(allSales).toBe(11_433_675_000n);
    // README tie-out: the README closing receivables counts UNPAID sales only. The settled remainder
    // (3,820,162,500) is paid at the END of this step — 08 posts every imported sale invoice, then
    // settles the «تسویه‌شده» ones, so 1201 lands exactly on the README closing.
    expect(README_TOTALS.receivablesOpening + unpaidSales).toBe(README_TOTALS.receivablesClosingUnique);

    const trace = fifoStockTrace(invoices);
    expect(trace.totalOpeningValue).toBe(README_TOTALS.stockValue);
    test.info().annotations.push({
      type: 'oversold',
      description: `${trace.oversold.length} sale line(s) exceed the running stock at their date: ${
        trace.oversold.join('; ') || 'none'
      }`,
    });

    // The drafts this step is about to post: exactly 143, all DRAFT (the 95 purchases are ISSUED).
    const before = await listInvoices(page);
    const draftSales = before.filter((i) => i.direction === 'SALE');
    expect(draftSales).toHaveLength(143);
    expect(draftSales.filter((i) => i.status === 'DRAFT')).toHaveLength(143);

    // The chart the posts must use; step 07 already added the input-VAT account 1402 on top of it.
    const chart = readCsv(SAMPLE_COMPANY_FILES.chartOfAccounts);
    const fileCodes = chart.rows.map((r) => r[chart.header.indexOf('کد حساب')]);
    const accountsBefore = await apiGet<Array<{ code: string; name?: string; balance: number | string }>>(page, 'accounting/accounts');
    const vouchersBefore = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;

    // Issue strictly one at a time (date ascending, ties by number) so FIFO order holds.
    const idByNumber = new Map(before.map((i) => [i.taxInvoiceNumber, i.id]));
    let firstPosted: { invoice: (typeof sales)[number]; entryId: number; finalPayable: bigint } | null = null;
    for (const invoice of sales) {
      const issued = await issueAndWait(page, idByNumber.get(invoice.number)!, invoice.number);
      if (!firstPosted && issued.journalEntryId !== null) {
        firstPosted = { invoice, entryId: issued.journalEntryId, finalPayable: rials(issued.finalPayable) };
      }
    }

    // After: every sale is ISSUED with a voucher and no error; no sale draft remains.
    const after = await listInvoices(page);
    const issuedSales = after.filter((i) => i.direction === 'SALE');
    expect(issuedSales).toHaveLength(143);
    for (const invoice of sales) {
      const posted = issuedSales.find((i) => i.taxInvoiceNumber === invoice.number)!;
      expect(posted.status, invoice.number).toBe('ISSUED');
      expect(posted.postingError, invoice.number).toBeNull();
      expect(posted.journalEntryId, invoice.number).not.toBeNull();
    }

    // One issue voucher per invoice over step 07, computed from the CSV (143 issues + the settlements
    // paid below): the engine books COGS and stock inside the same issue voucher, so no extra voucher
    // is expected. A different real delta fails here with the numbers in the message.
    const vouchersAfterIssue = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;
    test.info().annotations.push({
      type: 'vouchers',
      description: `issuing ${sales.length} sale invoices moved the voucher count from ${vouchersBefore} to ${vouchersAfterIssue} (delta ${vouchersAfterIssue - vouchersBefore})`,
    });
    expect(
      vouchersAfterIssue - vouchersBefore,
      `one issue voucher per sale invoice: ${sales.length} invoices issued, real delta ${vouchersAfterIssue - vouchersBefore}`,
    ).toBe(sales.length);

    // 1201 (debit-positive) measured right after issuing, before any settlement: receivables opening
    // + every unique sale incl. VAT = 13,273,675,000. The settled 3,820,162,500 comes back off below,
    // landing 1201 on the README closing at the end of this step.
    const accountsAfterIssue = await apiGet<Array<{ code: string; name?: string; balance: number | string }>>(page, 'accounting/accounts');
    // Nothing further may be created: the exact same single input-VAT account step 07 added.
    const createdAfterIssue = accountsAfterIssue
      .filter((a) => !fileCodes.includes(a.code))
      .map((a) => ({ code: a.code, name: a.name ?? '' }))
      .sort((a, b) => a.code.localeCompare(b.code));
    expect(createdAfterIssue, 'the sale issue phase creates nothing beyond 1402').toEqual([
      { code: '1402', name: 'مالیات بر ارزش افزوده خرید (اعتبار مالیاتی)' },
    ]);
    const balanceAfterIssue = (code: string) => balanceOf(accountsAfterIssue, code);
    const balanceBeforeIssue = (code: string) => balanceOf(accountsBefore, code);
    const receivableAfterIssue = balanceAfterIssue('1201');
    // Evidence for a mismatch: every account the sale issue phase moved (code name delta, debit-positive).
    const movedBySales = accountsAfterIssue
      .map((a) => ({ a, delta: balanceOf(accountsAfterIssue, a.code) - balanceOf(accountsBefore, a.code) }))
      .filter((m) => accountsBefore.some((b) => b.code === m.a.code) && m.delta !== 0n)
      .map((m) => `${m.a.code} ${m.a.name ?? ''} ${m.delta}`);
    test.info().annotations.push({ type: 'moved-by-sales', description: movedBySales.join('; ') });
    expect(receivableAfterIssue, `1201 after issuing; accounts the sales moved: ${movedBySales.join('; ')}`).toBe(13_273_675_000n);
    expect(receivableAfterIssue).toBe(README_TOTALS.receivablesOpening + allSales);
    // Hand-computed deltas after the issue phase (balances are debit-positive, credits are negative).
    expect(
      balanceAfterIssue('2201') - balanceBeforeIssue('2201'),
      'output VAT (2201) up by the sale VAT (credit)',
    ).toBe(-saleVatSum);
    expect(balanceAfterIssue('2301') - balanceBeforeIssue('2301'), '2301 does not move').toBe(0n);
    expect(
      balanceAfterIssue('4101') - balanceBeforeIssue('4101'),
      'revenue credits the sale lines excl. VAT',
    ).toBe(-saleLineSum);

    // Stock out: 1301 after 08 must equal the DERIVED closing stock (opening + purchases - COGS =
    // 249,383,200,000) — the hand-entered POS/return ops still ahead move it by a net of 0, so this
    // stays the month-end value checked at step 15. The FIFO layers must agree with the same replay.
    const valuation = await apiGet<{ totalInventoryValue: number | string; rows: Array<{ sku: string; quantity: number; fifoValue: number | string }> }>(
      page,
      'inventory/valuation',
    );
    const consumed = [...trace.consumedBySale.values()].reduce((acc, c) => acc + c, 0n);
    const closingFifoValue = [...trace.closingValueBySku.values()].reduce((acc, v) => acc + v, 0n);
    expect(rials(valuation.totalInventoryValue), '1301 after the sales = the derived closing stock').toBe(
      fixtureClosingStockValue(),
    );
    expect(rials(valuation.totalInventoryValue)).toBe(closingFifoValue);
    expect(closingFifoValue + consumed).toBe(README_TOTALS.stockValue + fifoPurchaseAmountSum(invoices));

    // Sampled items: ITM-1001 and one item of a multi-line purchase — quantity and FIFO value.
    const itemQuantity = async (sku: string) => {
      const items: Array<{ sku: string; quantity: number }> = [];
      for (let page_ = 1; page_ <= 3; page_ += 1) {
        items.push(...(await apiGet<{ data: Array<{ sku: string; quantity: number }> }>(page, `inventory/items?limit=100&page=${page_}`)).data);
      }
      const item = items.find((i) => i.sku === sku);
      expect(item, `item ${sku} is listed`).toBeDefined();
      return item!.quantity;
    };
    const multiPurchase = invoices.filter((i) => i.direction === 'PURCHASE' && i.lines.length > 1)[0];
    const samples = ['ITM-1001', multiPurchase.lines[0].itemCode];
    for (const sku of samples) {
      expect(BigInt(await itemQuantity(sku)), `quantity of ${sku} after the sales`).toBe(
        trace.closingQuantityBySku.get(sku)!,
      );
      // The valuation endpoint reports a per-item fifoValue row, so the value is asserted too.
      const row = valuation.rows.find((r) => r.sku === sku)!;
      expect(rials(row.fifoValue), `FIFO value of ${sku} after the sales`).toBe(trace.closingValueBySku.get(sku)!);
    }

    // The first posted voucher: sales debit 1201 (receivables) with the invoice's final payable,
    // and the voucher is balanced. Every line's account code is attached as evidence.
    expect(firstPosted, 'at least one sale posted').not.toBeNull();
    const voucher = await apiGet<{
      lines: Array<{ accountCode: string; description?: string; debit: number | string; credit: number | string }>;
      totalDebit: number | string;
      totalCredit: number | string;
    }>(page, `accounting/journal-entries/${firstPosted!.entryId}`);
    test.info().annotations.push({
      type: 'voucher',
      description: `${firstPosted!.invoice.number}: ${voucher.lines
        .map((l) => `${l.accountCode} debit ${l.debit} credit ${l.credit}`)
        .join('; ')}`,
    });
    expect(rials(voucher.totalDebit), 'the sale voucher is balanced').toBe(rials(voucher.totalCredit));
    const receivableLine = voucher.lines.find((l) => l.accountCode === '1201');
    expect(receivableLine, 'the sale voucher debits 1201').toBeDefined();
    expect(rials(receivableLine!.debit), `debit of 1201 in ${firstPosted!.invoice.number}`).toBe(firstPosted!.finalPayable);

    // COGS: is stock out and COGS on the same issue voucher? (The voucher count below assumes they are.)
    const hasStockOut = voucher.lines.some((l) => l.accountCode === '1301');
    const hasCogs = voucher.lines.some((l) => l.accountCode === '5101');
    test.info().annotations.push({
      type: 'cogs',
      description: `sale issue voucher ${firstPosted!.invoice.number}: 1301 ${hasStockOut ? 'present' : 'absent'}, 5101 ${hasCogs ? 'present' : 'absent'} -> COGS ${
        hasStockOut && hasCogs ? 'on the issue voucher' : 'not on the same voucher'
      }`,
    });
    // Output VAT: the product matches the account by name; the fixture's «مالیات بر ارزش افزوده
    // پرداختنی» 2201 must win over the engine default 2301 (both names contain «مالیات»).
    const outputVatLine = voucher.lines.find(
      (l) =>
        l.description === 'مالیات بر ارزش افزوده فروش' || l.description === 'مالیات بر ارزش افزوده پرداختنی',
    );
    expect(outputVatLine, 'the sale voucher has the output-VAT line').toBeDefined();
    expect(outputVatLine!.accountCode, 'output VAT uses the fixture 2201, not the default 2301').toBe('2201');

    // ---- Settle the «تسویه‌شده» sales through the user's status path ---------------------------------
    // payAndWait mirrors the invoicing page's pay button (PATCH invoicing/:id/pay), one invoice at a
    // time, in the same date order as the issues.
    expect(settled, 'the fixture marks settled sales to collect').not.toHaveLength(0);
    const paidEntryByNumber = new Map<string, number>();
    for (const invoice of settled) {
      const paid = await payAndWait(page, idByNumber.get(invoice.number)!, invoice.number);
      paidEntryByNumber.set(invoice.number, paid.paidJournalEntryId!);
    }
    const afterPaying = await listInvoices(page);
    for (const invoice of settled) {
      expect(afterPaying.find((i) => i.taxInvoiceNumber === invoice.number)!.status, invoice.number).toBe('PAID');
    }

    // Voucher delta after settling, computed from the CSV: one issue voucher per invoice + one
    // settlement voucher per settled invoice (143 + 46 here). A different real delta fails with the
    // real numbers in the message.
    const vouchersAtEnd = (await apiGet<{ total: number }>(page, 'accounting/journal-entries?limit=10')).total;
    test.info().annotations.push({
      type: 'vouchers',
      description: `paying ${settled.length} settled sales moved the voucher count to ${vouchersAtEnd} (total delta ${vouchersAtEnd - vouchersBefore} = ${sales.length} issues + ${settled.length} settlements)`,
    });
    expect(
      vouchersAtEnd - vouchersBefore,
      `one issue voucher per sale invoice plus one settlement voucher per settled sale: ${sales.length} + ${settled.length} expected, real delta ${vouchersAtEnd - vouchersBefore}`,
    ).toBe(sales.length + settled.length);

    // Fetch EVERY settlement voucher: balanced, and never touching the bank 1101 — collections settle
    // through the pinned petty cash 1102; the bank only moves per the statement (step 12).
    const settlementVouchers: Array<{
      number: string;
      lines: Array<{ accountCode: string; debit: number | string; credit: number | string }>;
    }> = [];
    for (const invoice of settled) {
      const settleVoucher = await apiGet<{
        lines: Array<{ accountCode: string; debit: number | string; credit: number | string }>;
        totalDebit: number | string;
        totalCredit: number | string;
      }>(page, `accounting/journal-entries/${paidEntryByNumber.get(invoice.number)!}`);
      settlementVouchers.push({ number: invoice.number, lines: settleVoucher.lines });
      expect(rials(settleVoucher.totalDebit), `settlement voucher of ${invoice.number} is balanced`).toBe(
        rials(settleVoucher.totalCredit),
      );
      expect(
        settleVoucher.lines.filter((l) => l.accountCode === '1101'),
        `settlement of ${invoice.number} must not touch the bank 1101`,
      ).toHaveLength(0);
      // The counter side is the pinned petty-cash account 1102, debited with exactly the collected amount.
      const cashLine = settleVoucher.lines.find((l) => l.accountCode === '1102');
      expect(cashLine, `settlement of ${invoice.number} has a 1102 line`).toBeDefined();
      expect(rials(cashLine!.debit), `1102 debited by ${invoice.number}`).toBe(invoice.totalInclVat);
      expect(rials(cashLine!.credit), `1102 not credited by ${invoice.number}`).toBe(0n);
    }

    // Evidence for the first settled invoice (date order): its settlement voucher, every line
    // annotated, clearing 1201 with exactly the invoice amount.
    const firstSettled = settled[0];
    const firstSettlement = settlementVouchers[0]!;
    test.info().annotations.push({
      type: 'voucher',
      description: `settlement of ${firstSettled.number}: ${firstSettlement.lines
        .map((l) => `${l.accountCode} debit ${l.debit} credit ${l.credit}`)
        .join('; ')}`,
    });
    const cleared = firstSettlement.lines.find((l) => l.accountCode === '1201');
    expect(cleared, `the settlement voucher of ${firstSettled.number} credits 1201`).toBeDefined();
    expect(rials(cleared!.credit), `1201 cleared by ${firstSettled.number}`).toBe(firstSettled.totalInclVat);
    // Which account is the counter side? The pinned petty cash 1102 (never the bank 1101).
    const counterAccounts = new Set(
      settlementVouchers.flatMap((v) => v.lines.map((l) => l.accountCode).filter((code) => code !== '1201')),
    );
    const cashName = accountsAfterIssue.find((a) => a.code === '1102')?.name ?? '';
    test.info().annotations.push({
      type: 'voucher',
      description: `${settlementVouchers.length} settlement vouchers clear 1201 and debit the counter account 1102 ${cashName}; counter-side codes: ${[...counterAccounts].join(', ')}`,
    });

    // End of step 08: 1201 = the README closing receivables, exactly — 13,273,675,000 issued minus
    // the settled 3,820,162,500 collected; 2101 is the README closing payables from step 07.
    const accountsAtEnd = await apiGet<Array<{ code: string; name?: string; balance: number | string }>>(page, 'accounting/accounts');
    const receivableAtEnd = balanceOf(accountsAtEnd, '1201');
    expect(receivableAtEnd).toBe(README_TOTALS.receivablesClosingUnique);
    expect(receivableAtEnd).toBe(9_453_512_500n);
    expect(receivableAtEnd).toBe(receivableAfterIssue - settledSales);
    const payableAtEnd = -balanceOf(accountsAtEnd, '2101');
    expect(payableAtEnd).toBe(5_420_780_000n);

    // Input VAT was posted in step 07; read its account from a purchase voucher and check the final
    // balance against the fixture opening: it must grow by exactly the purchase VAT.
    const firstPurchaseEntry = before.find((i) => i.direction === 'PURCHASE' && i.journalEntryId !== null)!;
    const purchaseVoucher = await apiGet<{
      lines: Array<{ accountCode: string; description?: string; debit: number | string; credit: number | string }>;
    }>(page, `accounting/journal-entries/${firstPurchaseEntry.journalEntryId}`);
    const inputVatLine = purchaseVoucher.lines.find((l) => l.description === 'مالیات بر ارزش افزوده خرید');
    expect(inputVatLine, 'a purchase voucher has the input-VAT line').toBeDefined();
    const inputVatCode = inputVatLine!.accountCode;
    expect(inputVatCode, 'input VAT is booked on 1402').toBe('1402');
    expect(balanceOf(accountsAtEnd, '1401'), '1401 stays at its opening 260,000,000').toBe(fixtureOpeningBalance('1401', 'debit'));
    expect(fixtureOpeningBalance('1401', 'debit')).toBe(260_000_000n);
    const inputVatBalance = balanceOf(accountsAtEnd, inputVatCode);
    expect(
      inputVatBalance - fixtureOpeningBalance(inputVatCode, 'debit'),
      `input VAT ${inputVatCode} grew by exactly the purchase VAT`,
    ).toBe(purchaseVatSum);

    // 1102 final = opening petty cash + settled sales - settled purchases (all from the fixture).
    const pettyCashAtEnd = balanceOf(accountsAtEnd, '1102');
    expect(pettyCashAtEnd).toBe(fixtureOpeningBalance('1102', 'debit') + settledSales - settledPurchases);
    // Output VAT 2201 and reserve 2301 deltas from their (credit) fixture openings: only 2201 moves.
    const outputVatAtEnd = balanceOf(accountsAtEnd, '2201');
    expect(outputVatAtEnd + fixtureOpeningBalance('2201', 'credit'), '2201 output VAT credit delta').toBe(
      -saleVatSum,
    );
    expect(balanceOf(accountsAtEnd, '2301') + fixtureOpeningBalance('2301', 'credit'), '2301 does not move').toBe(0n);
    expect(balanceOf(accountsAtEnd, '4101') - fixtureOpeningBalance('4101', 'debit')).toBe(-saleLineSum);
    expect(rials(valuation.totalInventoryValue)).toBe(fixtureClosingStockValue());

    test.info().annotations.push({
      type: 'end-of-08',
      description: `1201 ${receivableAtEnd}; 2101 ${payableAtEnd}; stock ${rials(valuation.totalInventoryValue)}; 1102 ${pettyCashAtEnd}; 2201 ${outputVatAtEnd}; input VAT ${inputVatCode} ${inputVatBalance}`,
    });
  });

  test('09 POS walk-in sale: 1 x ITM-1001 paid in cash [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const sale = M1_MONTH_OPERATIONS.posWalkInSale; // 1 x ITM-1001, 20,487,500 incl. VAT; no customer

    const accountsBefore = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const valuationBefore = await apiGet<{ totalInventoryValue: number | string }>(page, 'inventory/valuation');

    const created = await apiPost<{ invoice: { id: string }; replayed: boolean }>(page, 'invoicing/pos-sales', {
      idempotencyKey: 'm1-pos-1',
      lines: [{ code: sale.itemCode, quantity: Number(sale.quantity), unitPrice: Number(sale.unitPrice) }],
      payments: [{ method: 'CASH', amount: Number(sale.total) }],
    });
    expect(created.replayed, 'the first call is not a replay').toBe(false);

    // Posting is asynchronous (a suite-events job): wait for both the issue and the settlement voucher.
    const invoice = await waitForInvoice(page, created.invoice.id);
    expect(invoice.status, 'a cash POS sale is PAID at once').toBe('PAID');
    expect(rials(invoice.finalPayable), 'the walk-in sale total').toBe(sale.total);

    // The issue voucher carries revenue, output VAT, COGS and stock; the settlement clears 1201 to 1102.
    const issue = await journalVoucher(page, invoice.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `POS sale issue: ${voucherLineText(issue)}` });
    expect(creditOf(issue.lines, '4101'), 'revenue credit excl. VAT').toBe(sale.unitPrice);
    expect(creditOf(issue.lines, '2201'), 'output VAT credit').toBe(sale.vat);
    expect(debitOf(issue.lines, '5101'), 'COGS debit at FIFO cost').toBe(-sale.stockDelta);
    expect(creditOf(issue.lines, '1301'), 'stock credit at FIFO cost').toBe(-sale.stockDelta);

    const accountsAfter = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const valuationAfter = await apiGet<{ totalInventoryValue: number | string }>(page, 'inventory/valuation');
    expect(
      balanceOf(accountsAfter, '1102') - balanceOf(accountsBefore, '1102'),
      'petty cash up by the cash sale',
    ).toBe(sale.total);
    expect(balanceOf(accountsAfter, '1101') - balanceOf(accountsBefore, '1101'), 'the bank 1101 does not move').toBe(0n);
    expect(
      balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'),
      'receivable issued then settled: net zero',
    ).toBe(sale.receivablesDelta);
    expect(
      rials(valuationAfter.totalInventoryValue) - rials(valuationBefore.totalInventoryValue),
      'stock valuation out at the sale cost',
    ).toBe(sale.stockDelta);
  });

  test('10 sales return: CUST-001 returns 1 unit of INV-S-1403-0001 [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const salesReturn = M1_MONTH_OPERATIONS.salesReturn; // credit note linked to the original invoice

    const originalId = await findInvoiceIdByNumber(page, salesReturn.invoiceNumber);
    const accountsBefore = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const valuationBefore = await apiGet<{ totalInventoryValue: number | string }>(page, 'inventory/valuation');

    // The imported sale carries CUST-001 only as buyerInfo (no customerId), and it is unpaid, so the quick-sale
    // return (pos-sales returnOf: CREDIT needs a known customer, ORIGINAL needs a PAID sale) refuses it with 400.
    // The product path left is the plain invoice form: a RETURN-subject invoice linked to the sale.
    const original = await apiGet<{
      sellerInfo: unknown;
      buyerInfo: unknown;
      currency: string;
      fxRate: number | string;
      jurisdiction?: string;
      warehouseId?: number | null;
      einvoiceType?: unknown;
      items: Array<{ itemId?: string; sku?: string; description: string; unitPrice: number; vatRate?: number; quantity: number }>;
    }>(page, `invoicing/${originalId}`);
    expect(original.items[0].quantity, 'the original sold 2 units').toBe(2);
    const line = original.items[0];
    const returnBody = (quantity: number) => ({
      subject: 4,
      relatedInvoiceId: originalId,
      direction: 'SALE',
      sellerInfo: original.sellerInfo,
      buyerInfo: original.buyerInfo,
      currency: original.currency,
      ...(original.jurisdiction ? { jurisdiction: original.jurisdiction } : {}),
      ...(original.warehouseId ? { warehouseId: original.warehouseId } : {}),
      items: [
        {
          ...(line.itemId ? { itemId: line.itemId } : {}),
          ...(line.sku ? { sku: line.sku } : {}),
          description: line.description,
          quantity,
          unitPrice: line.unitPrice,
          ...(line.vatRate !== undefined ? { vatRate: line.vatRate } : {}),
          originalLine: 0,
        },
      ],
      status: 'ISSUED',
    });
    const created = await apiPost<{ id: string }>(page, 'invoicing', returnBody(1));

    const returned = await waitForInvoice(page, created.id);
    expect(returned.subject, 'the return invoice has subject RETURN (4)').toBe(4);
    expect(returned.relatedInvoiceId, 'the return is linked to the original sale').toBe(originalId);
    expect(rials(returned.finalPayable), 'one unit returned at the original price').toBe(salesReturn.total);

    // The return voucher mirrors revenue and VAT and takes the goods back at the sale's recorded cost.
    const voucher = await journalVoucher(page, returned.journalEntryId!);
    test.info().annotations.push({
      type: 'voucher',
      description: `return of ${salesReturn.invoiceNumber}: ${voucherLineText(voucher)}`,
    });
    expect(creditOf(voucher.lines, '1201'), 'the credit note credits the receivable').toBe(salesReturn.total);
    expect(debitOf(voucher.lines, '1301'), 'the goods come back into stock').toBe(salesReturn.stockDelta);

    const accountsAfter = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const valuationAfter = await apiGet<{ totalInventoryValue: number | string }>(page, 'inventory/valuation');
    expect(
      balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'),
      '1201 down by the credit note',
    ).toBe(salesReturn.receivablesDelta);
    expect(
      balanceOf(accountsAfter, '1301') - balanceOf(accountsBefore, '1301'),
      'ledger 1301 back by the sale cost',
    ).toBe(salesReturn.stockDelta);
    expect(
      rials(valuationAfter.totalInventoryValue) - rials(valuationBefore.totalInventoryValue),
      'FIFO valuation back by the sale cost',
    ).toBe(salesReturn.stockDelta);
    expect(balanceOf(accountsAfter, '1101') - balanceOf(accountsBefore, '1101'), 'the bank 1101 does not move').toBe(0n);

    // Only one of the two sold units is left after the first return: a second return of 2 units must fail.
    const token = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { accessToken?: string }).accessToken : undefined;
    }, SESSION_STORAGE_KEY);
    expect(token, 'the test session is in localStorage').toBeTruthy();
    const refused = await page.request.post('/api/backend/enterprise-hub/invoicing', {
      headers: { Authorization: `Bearer ${token}` },
      data: returnBody(2),
    });
    expect(refused.status(), 'a return beyond the quantity left is refused with 400').toBe(400);
  });

  test('11 cheque received: CUST-002 settles INV-S-1403-0002, held in hand [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/cheques');
    const cheque = M1_MONTH_OPERATIONS.chequeReceived; // 36,712,500 to 1110, not deposited

    // Tenant setup: The M1 sample company uses custom CSV chart e2e/fixtures/sample-company/chart-of-accounts.csv
    // where 1110 is explicitly defined as 'اسناد دریافتنی نزد صندوق' (not land) and 1201 is receivables.
    // We pin the tenant's cheque creation roles to these custom fixture accounts.
    const pinned = await apiPut(page, 'posting-rules/cheque.received.create/roles/receivable', { accountCode: '1201' });
    expect(pinned, 'PUT posting-rules cheque.received.create receivable -> 1201').toBe(204);
    const pinnedNotes = await apiPut(page, 'posting-rules/cheque.received.create/roles/cheques_receivable', { accountCode: '1110' });
    expect(pinnedNotes, 'PUT posting-rules cheque.received.create cheques_receivable -> 1110').toBe(204);
    const accountsBefore = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    // ChequeDirection is lowercase 'received'; amount may be a number or a decimal string.
    const created = await apiPost<{ id: number; status: string }>(page, 'cheques', {
      direction: 'received',
      chequeNumber: 'M1-CHQ-0001',
      amount: Number(cheque.amount),
      issueDate: '2024-05-02',
      dueDate: '2026-05-01',
      partyName: 'بهرام آذرخش نمونه',
      partyCode: cheque.partyCode,
      bankName: 'بانک ملت نمونه',
    });
    expect(created.status, 'a new cheque stays registered (not deposited)').toBe('registered');

    const detail = await apiGet<{ status: string; events: Array<{ toStatus: string; journalEntryId: number | null }> }>(
      page,
      `cheques/${created.id}`,
    );
    expect(detail.status, 'the cheque is not transitioned').toBe('registered');
    const creation = detail.events.find((event) => event.journalEntryId !== null);
    expect(creation, 'the creation posted a voucher').toBeDefined();
    const voucher = await journalVoucher(page, creation!.journalEntryId!);
    test.info().annotations.push({
      type: 'voucher',
      description: `cheque ${cheque.invoiceNumber} creation: ${voucherLineText(voucher)}`,
    });

    const accountsAfter = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(
      balanceOf(accountsAfter, '1110') - balanceOf(accountsBefore, '1110'),
      'notes receivable in hand up by the cheque',
    ).toBe(cheque.amount);
    // The creation voucher must credit the receivable role; if the product credits another account this fails
    // with the actual voucher lines in the annotation above (do not adapt the assertion).
    expect(
      balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'),
      'the creation voucher credits the receivable 1201',
    ).toBe(cheque.receivablesDelta);
    expect(balanceOf(accountsAfter, '1101') - balanceOf(accountsBefore, '1101'), 'the bank 1101 does not move').toBe(0n);
  });

  test('12 bank reconciliation with bank-statement.csv: 100 lines matched [E3]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting/bank/reconcile');
    // The statement is unmatched by design in this fixture: its 100 lines are not the invoices settled in
    // steps 07-11 (the book has no 1101 movement in the period), and their text says «تسویه فاکتور فروش» /
    // «پرداخت به تأمین‌کننده». Posting them to 1201 / 2101 would break the README closings (steps 13, 14),
    // so, as a real user must, the owner picks the counter account: a clearing account 1199 created through
    // the real chart API, and the tenant's recon category-to-account settings point the two categories at it.
    const deposits = 1_270_000_000n;
    const withdrawals = 1_285_000_000n;
    const lines = readCsv(SAMPLE_COMPANY_FILES.bankStatement);
    expect(lines.rows).toHaveLength(100);

    const accountsBefore = await apiGet<Array<{ id: number; code: string; balance: number | string }>>(page, 'accounting/accounts');
    const bankLedger = accountsBefore.find((a) => a.code === '1101');
    expect(bankLedger, 'ledger account 1101 exists').toBeDefined();
    expect(balanceOf(accountsBefore, '1101'), '1101 opens at the fixture opening').toBe(fixtureOpeningBalance('1101', 'debit'));

    await apiPost(page, 'accounting/accounts', { code: '1199', name: 'حساب واسط تطبیق بانکی', accountType: 'ASSET' });
    const bankAccount = await apiPost<{ id: number }>(page, 'banking/accounts', {
      name: 'بانک ملت - جاری ریالی نمونه',
      bankCode: 'mellat',
      accountNumber: '1000000000001',
      ledgerAccountId: bankLedger!.id,
      openingBalance: Number(fixtureOpeningBalance('1101', 'debit')),
    });
    const settingsStatus = await apiPut(page, 'banking/recon/settings', { categoryAccounts: { sale: '1199', purchase: '1199' } });
    expect(settingsStatus, 'PUT banking/recon/settings').toBe(200);

    // Upload the file through the real route, then answer whatever the prerequisite checks ask.
    const token = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { accessToken?: string }).accessToken : undefined;
    }, SESSION_STORAGE_KEY);
    const headers = { Authorization: `Bearer ${token}` };
    const uploaded = await page.request.post(`/api/backend/enterprise-hub/banking/recon/sessions?bankAccountId=${bankAccount.id}`, {
      headers,
      multipart: {
        file: { name: 'bank-statement.csv', mimeType: 'text/csv', buffer: fs.readFileSync(SAMPLE_COMPANY_FILES.bankStatement) },
      },
    });
    expect(uploaded.status(), `upload: ${(await uploaded.text()).slice(0, 500)}`).toBe(201);
    type Check = { code: string; severity: string; message: string; choices: Array<{ id: string; label: string }> };
    type Session = { id: number; status: string; checks: Check[] };
    let session = (await uploaded.json()) as Session;
    test.info().annotations.push({
      type: 'recon-checks',
      description: `status ${session.status}; checks: ${session.checks.map((c) => `${c.code}/${c.severity}[${c.choices.map((x) => x.id).join('|')}]`).join('; ') || 'none'}`,
    });
    // The statement's Persian header row is not a known bank profile, so the file asks for a column mapping;
    // the person maps the columns once (0-based, as in the file: date, time, description, withdrawal, deposit,
    // balance, reference).
    if (session.status === 'needs_mapping') {
      session = await apiPost<Session>(
        page,
        `banking/recon/sessions/${session.id}/mapping`,
        { columnMap: { date: 0, time: 1, description: 2, withdrawal: 3, deposit: 4, balance: 5, reference: 6 } },
        200,
      );
      test.info().annotations.push({
        type: 'recon-checks-after-mapping',
        description: `status ${session.status}; checks: ${session.checks.map((c) => `${c.code}/${c.severity}[${c.choices.map((x) => x.id).join('|')}]`).join('; ') || 'none'}`,
      });
    }
    // Only the account confirmation is answered here (the file carries no account number); any other open
    // question fails the step with its text rather than being answered blindly.
    for (const check of session.checks.filter((c) => c.code === 'account_match')) {
      const choice = check.choices.find((c) => c.id === `account:${bankAccount.id}`);
      if (choice) {
        session = await apiPost<Session>(page, `banking/recon/sessions/${session.id}/answers`, { code: 'account_match', choice: choice.id }, 200);
      }
    }
    expect(session.status, `prerequisites: ${session.checks.map((c) => `${c.code}: ${c.message}`).join(' | ')}`).toBe('ready');

    type Review = {
      counts: { matched: number; suggested: number; unmatched: number; drafts: number };
      drafts: Array<{ id: number; status: string; counterAccountCode: string | null }>;
      unmatched: Array<{ id: number; depositRial: string; draft: { id: number } | null }>;
    };
    const committed = await apiPost<Review>(page, `banking/recon/sessions/${session.id}/commit`, {}, 200);
    test.info().annotations.push({ type: 'recon-commit', description: JSON.stringify(committed.counts) });
    expect(committed.counts.matched + committed.counts.suggested, 'nothing in the book matches this statement').toBe(0);
    // The classifier recognises the receipts («تسویه فاکتور فروش») but not every payment text; the lines it cannot
    // classify are answered one by one by the person (category + counter account), as in the review screen.
    const drafts = [...committed.drafts];
    const unclassified = committed.unmatched.filter((row) => row.draft === null);
    test.info().annotations.push({
      type: 'recon-unclassified',
      description: `${unclassified.length} of 100 lines without a draft after commit (deposits among them: ${unclassified.filter((r) => BigInt(r.depositRial) > 0n).length})`,
    });
    for (const row of unclassified) {
      const answered = await apiPost<{ draft: { id: number; counterAccountCode: string | null } | null }>(
        page,
        `banking/recon/items/${row.id}/answer`,
        { choiceId: BigInt(row.depositRial) > 0n ? 'sale' : 'purchase', counterAccountCode: '1199', remember: false },
        200,
      );
      expect(answered.draft, `a draft for statement item ${row.id}`).not.toBeNull();
      drafts.push({ id: answered.draft!.id, status: 'draft', counterAccountCode: answered.draft!.counterAccountCode });
    }
    expect(drafts, 'one draft per statement line').toHaveLength(100);
    expect(new Set(drafts.map((d) => d.counterAccountCode)), 'every draft uses the clearing account').toEqual(new Set(['1199']));

    const approved = await apiPost<Array<{ id: number; status: string; reason?: string }>>(
      page,
      'banking/recon/drafts/approve',
      { draftIds: drafts.map((d) => d.id) },
      200,
    );
    const notPosted = approved.filter((r) => r.status !== 'posted');
    expect(notPosted, `drafts not posted: ${JSON.stringify(notPosted.slice(0, 3))}`).toHaveLength(0);
    expect(approved).toHaveLength(100);

    const review = await apiGet<Review>(page, `banking/recon/sessions/${session.id}/review`);
    test.info().annotations.push({ type: 'recon-review', description: JSON.stringify(review.counts) });
    expect(review.counts.unmatched, 'no statement line left unreconciled').toBe(0);
    expect(review.counts.suggested, 'no suggested match left open').toBe(0);

    const accountsAfter = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(balanceOf(accountsAfter, '1199'), '1199 net debit = withdrawals - deposits').toBe(withdrawals - deposits);
    expect(balanceOf(accountsAfter, '1199')).toBe(15_000_000n);
    expect(balanceOf(accountsAfter, '1101'), '1101 = the statement closing').toBe(M1_EXPECTED_CLOSING.bankBalance);
    expect(balanceOf(accountsAfter, '1201'), '1201 unchanged by the clearing postings').toBe(balanceOf(accountsBefore, '1201'));
    expect(-balanceOf(accountsAfter, '2101'), '2101 unchanged by the clearing postings').toBe(-balanceOf(accountsBefore, '2101'));
    expect(balanceOf(accountsAfter, '1201')).toBe(M1_EXPECTED_CLOSING.receivables);
    expect(-balanceOf(accountsAfter, '2101')).toBe(M1_EXPECTED_CLOSING.payables);
  });

  // ---- Month-end assertions against the README totals --------------------------------------------------

  test('13 receivables 1201 equal the expected closing [E4]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting/reports');
    const accounts = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(balanceOf(accounts, '1201'), '1201 closing receivables').toBe(M1_EXPECTED_CLOSING.receivables);
  });

  test('14 payables 2101 equal the expected closing [E4]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting/reports');
    const accounts = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(-balanceOf(accounts, '2101'), '2101 closing payables (credit-positive)').toBe(M1_EXPECTED_CLOSING.payables);
  });

  test('15 stock value 1301 equals the expected closing [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/inventory');
    const accounts = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const ledger = balanceOf(accounts, '1301');
    const valuation = await apiGet<{ totalInventoryValue: number | string }>(page, 'inventory/valuation');
    const fifo = rials(valuation.totalInventoryValue);
    // Two separate equalities so a ledger-vs-FIFO difference is visible with both numbers in the message.
    expect(ledger, `ledger 1301 ${ledger} vs expected closing`).toBe(M1_EXPECTED_CLOSING.stockValue);
    expect(fifo, `inventory/valuation ${fifo} vs expected closing`).toBe(M1_EXPECTED_CLOSING.stockValue);
    expect(ledger, `ledger 1301 ${ledger} vs FIFO valuation ${fifo}`).toBe(fifo);
  });

  test('16 bank 1101 equals the reconciled statement balance [E3]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting/bank');
    const accounts = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    expect(balanceOf(accounts, '1101'), '1101 closing = statement closing').toBe(M1_EXPECTED_CLOSING.bankBalance);
    expect(M1_EXPECTED_CLOSING.bankBalance).toBe(2_485_000_000n);
  });

  test('17 trial balance is balanced: total debit = total credit [E3]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting/chart');
    const trial = await apiGet<{ totalDebit: number | string; totalCredit: number | string }>(
      page,
      'accounting/trial-balance',
    );
    expect(rials(trial.totalDebit), 'trial balance total debit').toBe(rials(trial.totalCredit));

    // «وضعیت تراز دفاتر» shows «تراز», not «ناتراز» (see e2e/app/03-accounting.spec.ts).
    const balance = page.locator('[data-slot="card"]').filter({ hasText: 'وضعیت تراز دفاتر' });
    await expect(balance).toBeVisible();
    await expect(balance).toContainText('تراز');
    await expect(balance).not.toContainText('ناتراز');
  });

  // ---- S5 POS and S6 treasury over HTTP (#1473 gaps) --------------------------------------------------
  // Steps 17a-17h run after the month-end checks 13-17 on purpose: they use items, invoices, cheques and
  // funds of their own, but they post vouchers that move 1201/1301/valuation/1102, which steps 13-16 pin to
  // the README closing. Steps 18+ read their own baselines, so nothing after this block changes.
  const today = (): string => new Date().toISOString().slice(0, 10);
  type AccountBalances = Array<{ code: string; balance: number | string }>;
  /** Like `balanceOf`, but 0 for an account the tenant does not have yet (created on first use by the product). */
  const balanceOrZero = (accounts: AccountBalances, code: string): bigint =>
    accounts.some((a) => a.code === code) ? balanceOf(accounts, code) : 0n;
  const s5 = {
    sku: 'M1-S5-POS',
    barcode: '6260000M1S50001',
    unitCost: 600_000,
    inbound: 10,
    minQuantity: 6,
  };
  type StockRow = { id: number; sku: string; barcode: string; quantity: number; minQuantity: number; isLowStock: boolean };
  const stockRows = async (page: Page, query: string): Promise<StockRow[]> =>
    (await apiGet<{ data: StockRow[] }>(page, `inventory/items?${query}`)).data;
  const rawPost = async (page: Page, route: string, data: unknown) =>
    page.request.post(`/api/backend/enterprise-hub/${route}`, {
      headers: { Authorization: `Bearer ${await sessionToken(page)}` },
      data,
    });

  test('17a POS barcode lookup: the item is found by its barcode, 10 units, above its reorder point [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    await apiPost(page, 'inventory/items', {
      sku: s5.sku,
      barcode: s5.barcode,
      name: 'کالای آزمون صندوق S5',
      minQuantity: s5.minQuantity,
    });
    await apiPost(page, 'inventory/movements/inbound', {
      sku: s5.sku,
      quantity: s5.inbound,
      unitPurchaseCost: s5.unitCost,
      batchNumber: 'M1-S5-L1',
    });

    // The counter finds the item by its barcode (the search box of the POS screen).
    const found = await stockRows(page, `search=${encodeURIComponent(s5.barcode)}`);
    expect(found, 'the barcode finds exactly the one item').toHaveLength(1);
    expect(found[0]).toMatchObject({
      sku: s5.sku,
      barcode: s5.barcode,
      quantity: s5.inbound,
      minQuantity: s5.minQuantity,
      isLowStock: false,
    });
    const lowBefore = await stockRows(page, `lowStockOnly=true&search=${s5.sku}`);
    expect(lowBefore, '10 units are above the reorder point of 6: not on the reorder list yet').toHaveLength(0);

    // The sale endpoint takes the same code; one that matches no item is refused.
    const unknown = await rawPost(page, 'invoicing/pos-sales', {
      idempotencyKey: 'm1-s5-unknown-barcode',
      lines: [{ code: '0000000000000', quantity: 1, unitPrice: 1000, vatRate: 10 }],
      payments: [{ method: 'CASH', amount: 1100 }],
    });
    expect(unknown.status(), 'an unknown barcode is refused with 404').toBe(404);
  });

  test('17b POS sale with a line and an invoice discount: VAT on the discounted base, revenue posted net [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    // 2 x 1,000,000 = 2,000,000; line 10% -> 200,000 off; invoice discount 180,000 spread before VAT:
    // taxable 1,620,000; VAT 10% = 162,000; payable 1,782,000; revenue (4101) 1,620,000; FIFO cost 2 x 600,000.
    const sale = (key: string, cash: number) => ({
      idempotencyKey: `m1-s5-${key}`,
      lines: [{ code: s5.barcode, quantity: 2, unitPrice: 1_000_000, discountPercent: 10, vatRate: 10 }],
      invoiceDiscount: 180_000,
      payments: [{ method: 'CASH', amount: cash }],
    });
    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const created = await apiPost<{
      invoice: {
        id: string;
        items: Array<{ sku?: string; discount: number }>;
        totalDiscount: number;
        invoiceDiscount: number;
        totalTax: number;
        finalPayable: number;
      };
      replayed: boolean;
    }>(page, 'invoicing/pos-sales', sale('discount', 1_782_000));
    expect(created.replayed).toBe(false);
    expect(created.invoice.items[0].sku, 'the barcode resolved to the item').toBe(s5.sku);
    expect(created.invoice.items[0].discount, 'the line carries its own 10% discount').toBe(200_000);
    expect(created.invoice.totalDiscount, 'line 200,000 + invoice 180,000').toBe(380_000);
    expect(created.invoice.invoiceDiscount).toBe(180_000);
    expect(created.invoice.totalTax, 'VAT on the discounted base 1,620,000').toBe(162_000);
    expect(created.invoice.finalPayable).toBe(1_782_000);

    const invoice = await waitForInvoice(page, created.invoice.id, { paid: true });
    expect(invoice.status, 'a cash POS sale is PAID at once').toBe('PAID');
    const issue = await journalVoucher(page, invoice.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `POS discount sale: ${voucherLineText(issue)}` });
    expect(creditOf(issue.lines, '4101'), 'revenue is posted net of both discounts').toBe(1_620_000n);
    expect(creditOf(issue.lines, '2201'), 'output VAT on the discounted base').toBe(162_000n);
    expect(debitOf(issue.lines, '1201'), 'receivable = payable').toBe(1_782_000n);
    expect(debitOf(issue.lines, '5101'), 'COGS at FIFO cost').toBe(1_200_000n);
    expect(creditOf(issue.lines, '1301')).toBe(1_200_000n);
    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const moved = (code: string) => balanceOf(accountsAfter, code) - balanceOf(accountsBefore, code);
    expect(moved('4101'), 'revenue (credit) 1,620,000').toBe(-1_620_000n);
    expect(moved('2201'), 'VAT payable (credit) 162,000').toBe(-162_000n);
    expect(moved('1102'), 'cash up by the discounted payable').toBe(1_782_000n);
    expect(moved('1201'), 'issued then settled: net zero').toBe(0n);

    // Paying the undiscounted amount (2,200,000 incl. VAT) is refused with 400.
    const undiscounted = await rawPost(page, 'invoicing/pos-sales', sale('discount-bad', 2_200_000));
    expect(undiscounted.status(), 'payments must equal the discounted payable').toBe(400);
  });

  test('17c POS card settlement: the card part clears to the POS clearing account, the cash part to petty cash [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    // The 18-account chart has no POS clearing account: create it through the chart API and pin the card role
    // of the card-first sale settlement to it, as step 07 does for cash.
    const chart = await apiGet<Array<{ code: string }>>(page, 'accounting/accounts');
    if (!chart.some((a) => a.code === '1015')) {
      await apiPost(page, 'accounting/accounts', { code: '1015', name: 'حساب واسط پوز', accountType: 'ASSET' });
    }
    const pinned = await apiPut(page, 'posting-rules/invoice.sale.settle_card_first/roles/pos_clearing', { accountCode: '1015' });
    expect(pinned, 'PUT posting-rules invoice.sale.settle_card_first pos_clearing -> 1015').toBe(204);

    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    // 3 x 1,000,000 + 10% VAT = 3,300,000, paid 2,000,000 by card and 1,300,000 in cash.
    const created = await apiPost<{ invoice: { id: string; finalPayable: number } }>(page, 'invoicing/pos-sales', {
      idempotencyKey: 'm1-s5-card',
      lines: [{ code: s5.barcode, quantity: 3, unitPrice: 1_000_000, vatRate: 10 }],
      payments: [
        { method: 'CARD', amount: 2_000_000 },
        { method: 'CASH', amount: 1_300_000 },
      ],
    });
    expect(created.invoice.finalPayable).toBe(3_300_000);
    const invoice = await waitForInvoice(page, created.invoice.id, { paid: true });
    expect(invoice.status, 'card plus cash settles the whole payable').toBe('PAID');

    const settle = await journalVoucher(page, invoice.paidJournalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `POS card settlement: ${voucherLineText(settle)}` });
    expect(debitOf(settle.lines, '1015'), 'card part to the POS clearing account').toBe(2_000_000n);
    expect(debitOf(settle.lines, '1102'), 'cash part to petty cash').toBe(1_300_000n);
    expect(creditOf(settle.lines, '1201'), 'the receivable is cleared in full').toBe(3_300_000n);
    const issue = await journalVoucher(page, invoice.journalEntryId!);
    expect(debitOf(issue.lines, '5101'), 'COGS 3 x 600,000').toBe(1_800_000n);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const moved = (code: string) => balanceOf(accountsAfter, code) - balanceOf(accountsBefore, code);
    expect(moved('1015')).toBe(2_000_000n);
    expect(moved('1102')).toBe(1_300_000n);
    expect(moved('1101'), 'the bank 1101 does not move').toBe(0n);
    expect(moved('1201'), 'issued then settled: net zero').toBe(0n);
  });

  test('17d low-stock reorder list: the item that fell below its reorder point is listed [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/inventory');
    // 10 units - 2 (17b) - 3 (17c) = 5, below the reorder point of 6.
    const listed = await stockRows(page, `lowStockOnly=true&search=${s5.sku}`);
    expect(listed, 'the item is on the reorder list').toHaveLength(1);
    expect(listed[0]).toMatchObject({ sku: s5.sku, quantity: 5, minQuantity: s5.minQuantity, isLowStock: true });
    const batches = await apiGet<Array<{ remainingValue: number | string }>>(page, `inventory/items/${s5.sku}/batches`);
    expect(
      batches.reduce((sum, batch) => sum + rials(batch.remainingValue), 0n),
      '5 units left at 600,000',
    ).toBe(3_000_000n);
  });

  // ---- S6 treasury over HTTP ---------------------------------------------------------------------------
  const s6 = {
    partyCode: '',
    partyName: '',
    invoiceA: { id: '', total: 6_600_000n },
    invoiceB: { id: '', total: 4_400_000n },
  };

  test('17e cheque bounce: a received cheque bounces, the receivable is restored and the ledger reverses [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/cheques');
    const amount = 5_000_000n;
    // Step 11 pinned the creation roles; the direct bounce (registered -> bounced) has its own posting rule.
    const receivablePin = await apiPut(page, 'posting-rules/cheque.received.bounce_direct/roles/receivable', { accountCode: '1201' });
    expect(receivablePin, 'PUT posting-rules cheque.received.bounce_direct receivable -> 1201').toBe(204);
    const notesPin = await apiPut(page, 'posting-rules/cheque.received.bounce_direct/roles/cheques_receivable', { accountCode: '1110' });
    expect(notesPin, 'PUT posting-rules cheque.received.bounce_direct cheques_receivable -> 1110').toBe(204);

    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const created = await apiPost<{ id: number; status: string }>(page, 'cheques', {
      direction: 'received',
      chequeNumber: 'M1-CHQ-0002',
      amount: Number(amount),
      issueDate: '2024-05-03',
      dueDate: '2026-05-01',
      partyName: 'مشتری آزمون چک برگشتی',
      partyCode: 'CUST-003',
      bankName: 'بانک ملت نمونه',
    });
    expect(created.status).toBe('registered');
    const registered = await apiGet<{ events: Array<{ toStatus: string; journalEntryId: number | null }> }>(
      page,
      `cheques/${created.id}`,
    );
    const creationEntry = registered.events.find((e) => e.journalEntryId !== null)?.journalEntryId;
    expect(creationEntry, 'the creation posted a voucher').toBeTruthy();
    const creation = await journalVoucher(page, creationEntry!);
    expect(debitOf(creation.lines, '1110'), 'creation: notes receivable in hand').toBe(amount);
    expect(creditOf(creation.lines, '1201'), 'creation: receivable credited').toBe(amount);

    const bounced = await apiPost<{ status: string; events: Array<{ toStatus: string; journalEntryId: number | null }> }>(
      page,
      `cheques/${created.id}/transition`,
      { status: 'bounced', note: 'برگشت در آزمون M1' },
      200,
    );
    expect(bounced.status, 'the cheque is bounced').toBe('bounced');
    const bounceEntry = bounced.events.find((e) => e.toStatus === 'bounced')?.journalEntryId;
    expect(bounceEntry, 'the bounce posted a voucher').toBeTruthy();
    const reversal = await journalVoucher(page, bounceEntry!);
    test.info().annotations.push({ type: 'voucher', description: `cheque bounce: ${voucherLineText(reversal)}` });
    expect(debitOf(reversal.lines, '1201'), 'bounce: the receivable is restored').toBe(amount);
    expect(creditOf(reversal.lines, '1110'), 'bounce: notes receivable leave the hand').toBe(amount);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'), 'created then bounced: 1201 net zero').toBe(0n);
    expect(balanceOf(accountsAfter, '1110') - balanceOf(accountsBefore, '1110'), 'created then bounced: 1110 net zero').toBe(0n);

    const report = await apiGet<{ items: Array<{ id: number; status: string }> }>(page, 'cheques/bounced');
    expect(report.items.find((c) => c.id === created.id)?.status, 'the bounced-cheques report lists it').toBe('bounced');
  });

  test('17f two issued sales invoices for the receipt: 6,600,000 and 4,400,000 incl. VAT [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const originalId = await findInvoiceIdByNumber(page, M1_MONTH_OPERATIONS.salesReturn.invoiceNumber);
    const original = await apiGet<{ sellerInfo: unknown; buyerInfo: { name: string; partyCode?: string }; currency: string }>(
      page,
      `invoicing/${originalId}`,
    );
    s6.partyCode = original.buyerInfo.partyCode ?? M1_MONTH_OPERATIONS.salesReturn.partyCode;
    s6.partyName = original.buyerInfo.name;
    // Service lines (no stock item): the invoices move receivables, revenue and VAT only.
    const issue = async (description: string, unitPrice: number, total: bigint): Promise<string> => {
      const created = await apiPost<{ id: string }>(page, 'invoicing', {
        direction: 'SALE',
        sellerInfo: original.sellerInfo,
        buyerInfo: original.buyerInfo,
        currency: original.currency,
        items: [{ description, quantity: 1, unitPrice, vatRate: 10 }],
        status: 'ISSUED',
      });
      const posted = await waitForInvoice(page, created.id);
      expect(posted.status, `${description} stays ISSUED (unpaid)`).toBe('ISSUED');
      expect(rials(posted.finalPayable), `${description} payable`).toBe(total);
      return created.id;
    };
    s6.invoiceA.id = await issue('خدمات آزمون خزانه الف', 6_000_000, s6.invoiceA.total);
    s6.invoiceB.id = await issue('خدمات آزمون خزانه ب', 4_000_000, s6.invoiceB.total);
  });

  test('17g receipt of 7,000,000 allocated partially across two invoices: exact remaining balances, overpayment refused, posted through the receivable control account [E1] [#1473 S6]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/treasury');
    // #1608: the treasury posts the party side through the receivable posting role (the tenant's own trade
    // receivable, 1201 on this chart), never through a hard-coded 1020. The cash box 1011 is created on first
    // use; the chart has no 1020 or 2010 and this step must not add them.
    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const codesBefore = new Set(accountsBefore.map((a) => a.code));
    // The party's own receivable (ledger of 1201 filtered to the party), from the start of time to today.
    type PartyLedger = {
      closing: number | string;
      lines: Array<{ journalEntryId: number; partyCode: string | null; credit: number | string }>;
    };
    const partyLedger = () =>
      apiGet<PartyLedger>(
        page,
        `accounting/reports/ledger?accountCode=1201&partyCode=${s6.partyCode}&from=2020-01-01&to=${today()}`,
      );
    const partyReceivable = async (): Promise<bigint> => rials((await partyLedger()).closing);
    const partyBefore = await partyReceivable();

    const receipt = (cash: string, allocations: Array<{ invoiceId: string; amount: string }>) => ({
      kind: 'receipt',
      partyType: 'customer',
      partyCode: s6.partyCode,
      partyName: s6.partyName,
      docDate: today(),
      methods: [{ method: 'cash', amount: cash }],
      allocations,
    });
    const created = await apiPost<{
      id: number;
      docNumber: string;
      total: number | string;
      advanceRemaining: number | string;
      journalEntryId: number | null;
      allocations: Array<{ invoiceId: string; amount: number | string }>;
    }>(
      page,
      'treasury/documents',
      receipt('7000000', [
        { invoiceId: s6.invoiceA.id, amount: '6000000' },
        { invoiceId: s6.invoiceB.id, amount: '1000000' },
      ]),
    );
    expect(rials(created.total)).toBe(7_000_000n);
    expect(rials(created.advanceRemaining), 'everything is allocated: no advance').toBe(0n);
    expect(created.allocations.map((a) => [a.invoiceId, rials(a.amount)])).toEqual([
      [s6.invoiceA.id, 6_000_000n],
      [s6.invoiceB.id, 1_000_000n],
    ]);
    expect(created.journalEntryId, 'the receipt posted a voucher').not.toBeNull();
    const voucher = await journalVoucher(page, created.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `receipt ${created.docNumber}: ${voucherLineText(voucher)}` });
    expect(rials(voucher.totalDebit), 'the receipt voucher carries the 7,000,000 received').toBe(7_000_000n);
    // [#1473 S6] Cr receivable control 1201 (party side), Dr the cash box 1011 (money side); nothing on 1020/2010.
    expect(creditOf(voucher.lines, '1201'), 'receipt: the receivable control account 1201 is credited by the allocated amount').toBe(7_000_000n);
    expect(debitOf(voucher.lines, '1201'), 'receipt: 1201 is not debited').toBe(0n);
    expect(debitOf(voucher.lines, '1011'), 'receipt: the cash box 1011 (money side) is debited by the amount received').toBe(7_000_000n);
    expect(creditOf(voucher.lines, '1011'), 'receipt: the cash box is not credited').toBe(0n);
    expect(
      voucher.lines.map((l) => l.accountCode).sort(),
      'receipt: exactly two lines, 1011 and 1201 (no 1020, no 2010, no write-off or advance line)',
    ).toEqual(['1011', '1201']);
    for (const legacy of ['1020', '2010']) {
      expect(debitOf(voucher.lines, legacy) + creditOf(voucher.lines, legacy), `receipt: account ${legacy} is not used`).toBe(0n);
    }

    const open = async () =>
      (
        await apiGet<Array<{ invoiceId: string; outstanding: number | string }>>(
          page,
          `treasury/open-invoices?kind=receipt&ids=${s6.invoiceA.id},${s6.invoiceB.id}`,
        )
      ).map((row) => [row.invoiceId, rials(row.outstanding)]);
    const expectedOpen = [
      [s6.invoiceA.id, 600_000n], // 6,600,000 - 6,000,000
      [s6.invoiceB.id, 3_400_000n], // 4,400,000 - 1,000,000
    ];
    expect(await open(), 'remaining balances are exact').toEqual(expectedOpen);

    // One rial more than what is left on A, then on B: both are refused with 400 and change nothing.
    const overA = await rawPost(page, 'treasury/documents', receipt('600001', [{ invoiceId: s6.invoiceA.id, amount: '600001' }]));
    expect(overA.status(), 'overpaying invoice A is refused').toBe(400);
    const overB = await rawPost(page, 'treasury/documents', receipt('3400001', [{ invoiceId: s6.invoiceB.id, amount: '3400001' }]));
    expect(overB.status(), 'overpaying invoice B is refused').toBe(400);
    expect(await open(), 'a refused receipt leaves the balances untouched').toEqual(expectedOpen);
    const documents = await apiGet<Array<{ id: number }>>(page, `treasury/documents?kind=receipt&partyCode=${s6.partyCode}`);
    expect(documents.map((d) => d.id), 'only the accepted receipt exists').toEqual([created.id]);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(
      balanceOrZero(accountsAfter, '1011') - balanceOrZero(accountsBefore, '1011'),
      'the cash box is up by the receipt',
    ).toBe(7_000_000n);
    // [#1473 S6] The receivable drops by exactly the allocated amount, in total and for the party.
    expect(
      balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'),
      'receivable control 1201 falls by exactly the 7,000,000 allocated',
    ).toBe(-7_000_000n);
    const ledgerAfter = await partyLedger();
    expect(
      rials(ledgerAfter.closing) - partyBefore,
      "the party's own 1201 balance falls by exactly the 7,000,000 allocated",
    ).toBe(-7_000_000n);
    const receiptLine = ledgerAfter.lines.find((l) => l.journalEntryId === created.journalEntryId);
    expect(receiptLine?.partyCode, 'the receipt voucher line on 1201 carries the party').toBe(s6.partyCode);
    expect(receiptLine && rials(receiptLine.credit), "and credits the party's receivable by the allocated amount").toBe(7_000_000n);
    const codesAfter = new Set(accountsAfter.map((a) => a.code));
    for (const legacy of ['1020', '2010']) {
      expect(codesAfter.has(legacy), `the receipt did not create account ${legacy}`).toBe(codesBefore.has(legacy));
    }
  });

  test('17h petty cash: charge, receipt, settlement and refill post balanced vouchers [E3]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/accounting');
    const imprest = 10_000_000n;
    const expense = 2_500_000n;
    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const fundRoute = 'accounting/petty-cash/funds';

    const fund = await apiPost<{ id: number; ledgerAccountCode: string; status: string }>(page, fundRoute, {
      name: 'تنخواه فروشگاه M1',
      custodianName: 'مسئول صندوق نمونه',
      imprestAmount: Number(imprest),
    });
    expect(fund.status).toBe('ACTIVE');
    const fundCode = fund.ledgerAccountCode;

    const charge = await apiPost<{ kind: string; status: string; journalEntryId: number | null }>(
      page,
      `${fundRoute}/${fund.id}/charge`,
      { amount: Number(imprest), date: today(), accountCode: '1102' },
    );
    expect(charge).toMatchObject({ kind: 'CHARGE', status: 'POSTED' });
    const chargeVoucher = await journalVoucher(page, charge.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `petty cash charge: ${voucherLineText(chargeVoucher)}` });
    expect(debitOf(chargeVoucher.lines, fundCode), 'charge debits the fund').toBe(imprest);
    expect(creditOf(chargeVoucher.lines, '1102'), 'charge credits the source account').toBe(imprest);

    const receipt = await apiPost<{ id: number; status: string; journalEntryId: number | null }>(
      page,
      `${fundRoute}/${fund.id}/expenses`,
      { amount: Number(expense), date: today(), accountCode: '6101', description: 'لوازم مصرفی فروشگاه', receiptNumber: 'M1-R-1' },
    );
    expect(receipt.status, 'a receipt waits for settlement').toBe('PENDING');
    expect(receipt.journalEntryId, 'and posts nothing yet').toBeNull();

    const settled = await apiPost<{
      fund: { balance: number | string; pending: number | string };
      transactions: Array<{ id: number; kind: string; status: string; journalEntryId: number | null }>;
    }>(
      page,
      `${fundRoute}/${fund.id}/settle`,
      { expenseIds: [receipt.id], date: today(), replenishFromAccountCode: '1102' },
      200,
    );
    const settledReceipt = settled.transactions.find((t) => t.id === receipt.id)!;
    expect(settledReceipt.status).toBe('SETTLED');
    const settleVoucher = await journalVoucher(page, settledReceipt.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `petty cash settlement: ${voucherLineText(settleVoucher)}` });
    expect(debitOf(settleVoucher.lines, '6101'), 'settlement books the expense').toBe(expense);
    expect(creditOf(settleVoucher.lines, fundCode), 'settlement credits the fund').toBe(expense);
    const refill = settled.transactions.find((t) => t.kind === 'CHARGE' && t.journalEntryId !== charge.journalEntryId)!;
    const refillVoucher = await journalVoucher(page, refill.journalEntryId!);
    expect(debitOf(refillVoucher.lines, fundCode), 'the refill restores the fund').toBe(expense);
    expect(creditOf(refillVoucher.lines, '1102')).toBe(expense);
    expect(rials(settled.fund.balance), 'the fund is back at its imprest').toBe(imprest);
    expect(rials(settled.fund.pending)).toBe(0n);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const moved = (code: string) => balanceOrZero(accountsAfter, code) - balanceOrZero(accountsBefore, code);
    expect(moved(fundCode), 'ledger balance of the fund = its imprest').toBe(imprest);
    expect(moved('6101'), 'expense account up by the receipt').toBe(expense);
    expect(moved('1102'), 'source account down by the charge plus the refill').toBe(-(imprest + expense));
  });

  test('17i payment of 6,000,000 allocated partially across two purchase invoices: exact remaining balances, overpayment refused, posted through payable control 2101 [E2] [#1473 S6]', async ({
    page,
  }) => {
    await loginAsTestTenant(page, '/app/treasury');
    const originalId = await findInvoiceIdByNumber(page, M1_MONTH_OPERATIONS.salesReturn.invoiceNumber);
    const original = await apiGet<{ sellerInfo: unknown; currency: string }>(page, `invoicing/${originalId}`);
    const suppliers = await apiGet<{ data: Array<{ code: string; name: string }> }>(
      page,
      'parties?role=supplier&limit=5',
    );
    expect(suppliers.data.length, 'fixture has suppliers').toBeGreaterThan(0);
    const supplier = suppliers.data[0]!;

    const issuePurchase = async (description: string, unitPrice: number, total: bigint): Promise<string> => {
      const created = await apiPost<{ id: string }>(page, 'invoicing', {
        direction: 'PURCHASE',
        sellerInfo: { name: supplier.name, partyCode: supplier.code },
        buyerInfo: original.sellerInfo,
        currency: original.currency,
        items: [{ description, quantity: 1, unitPrice, vatRate: 10 }],
        status: 'ISSUED',
      });
      const posted = await waitForInvoice(page, created.id);
      expect(posted.status, `${description} stays ISSUED (unpaid)`).toBe('ISSUED');
      expect(rials(posted.finalPayable), `${description} payable`).toBe(total);
      return created.id;
    };

    const purAId = await issuePurchase('خدمات آزمون پرداخت خزانه الف', 5_000_000, 5_500_000n);
    const purBId = await issuePurchase('خدمات آزمون پرداخت خزانه ب', 3_000_000, 3_300_000n);

    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    type SupplierLedger = {
      closing: number | string;
      lines: Array<{ journalEntryId: number; partyCode: string | null; debit: number | string }>;
    };
    const supplierLedger = () =>
      apiGet<SupplierLedger>(
        page,
        `accounting/reports/ledger?accountCode=2101&partyCode=${supplier.code}&from=2020-01-01&to=${today()}`,
      );
    const payableBefore = rials((await supplierLedger()).closing);

    const payment = (cash: string, allocations: Array<{ invoiceId: string; amount: string }>) => ({
      kind: 'payment',
      partyType: 'supplier',
      partyCode: supplier.code,
      partyName: supplier.name,
      docDate: today(),
      methods: [{ method: 'cash', amount: cash }],
      allocations,
    });
    const created = await apiPost<{
      id: number;
      docNumber: string;
      total: number | string;
      advanceRemaining: number | string;
      journalEntryId: number | null;
      allocations: Array<{ invoiceId: string; amount: number | string }>;
    }>(
      page,
      'treasury/documents',
      payment('6000000', [
        { invoiceId: purAId, amount: '5000000' },
        { invoiceId: purBId, amount: '1000000' },
      ]),
    );
    expect(rials(created.total)).toBe(6_000_000n);
    expect(rials(created.advanceRemaining), 'everything is allocated: no advance').toBe(0n);
    expect(created.allocations.map((a) => [a.invoiceId, rials(a.amount)])).toEqual([
      [purAId, 5_000_000n],
      [purBId, 1_000_000n],
    ]);
    expect(created.journalEntryId, 'the payment posted a voucher').not.toBeNull();
    const voucher = await journalVoucher(page, created.journalEntryId!);
    test.info().annotations.push({
      type: 'voucher',
      description: `payment ${created.docNumber}: ${voucherLineText(voucher)}`,
    });
    expect(rials(voucher.totalDebit), 'the payment voucher carries the 6,000,000 paid').toBe(6_000_000n);
    expect(debitOf(voucher.lines, '2101'), 'payment: payable control 2101 is debited').toBe(6_000_000n);
    expect(creditOf(voucher.lines, '2101'), 'payment: 2101 is not credited').toBe(0n);
    expect(creditOf(voucher.lines, '1011'), 'payment: cash box 1011 is credited').toBe(6_000_000n);
    expect(debitOf(voucher.lines, '1011'), 'payment: 1011 is not debited').toBe(0n);
    expect(voucher.lines.map((l) => l.accountCode).sort()).toEqual(['1011', '2101']);

    const open = async () =>
      (
        await apiGet<Array<{ invoiceId: string; outstanding: number | string }>>(
          page,
          `treasury/open-invoices?kind=payment&ids=${purAId},${purBId}`,
        )
      ).map((row) => [row.invoiceId, rials(row.outstanding)]);
    const expectedOpen = [
      [purAId, 500_000n], // 5,500,000 - 5,000,000
      [purBId, 2_300_000n], // 3,300,000 - 1,000,000
    ];
    expect(await open(), 'remaining supplier invoice balances are exact').toEqual(expectedOpen);

    // Overpaying either purchase invoice by 1 rial is refused with 400 and changes nothing.
    const overA = await rawPost(page, 'treasury/documents', payment('500001', [{ invoiceId: purAId, amount: '500001' }]));
    expect(overA.status(), 'overpaying purchase invoice A is refused').toBe(400);
    const overB = await rawPost(page, 'treasury/documents', payment('2300001', [{ invoiceId: purBId, amount: '2300001' }]));
    expect(overB.status(), 'overpaying purchase invoice B is refused').toBe(400);
    expect(await open(), 'a refused payment leaves open balances untouched').toEqual(expectedOpen);
    const documents = await apiGet<Array<{ id: number }>>(
      page,
      `treasury/documents?kind=payment&partyCode=${supplier.code}`,
    );
    expect(documents.map((d) => d.id), 'only the accepted payment exists').toEqual([created.id]);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(balanceOf(accountsAfter, '2101') - balanceOf(accountsBefore, '2101'), '2101 debited by 6M').toBe(6_000_000n);
    expect(balanceOrZero(accountsAfter, '1011') - balanceOrZero(accountsBefore, '1011'), '1011 credited by 6M').toBe(
      -6_000_000n,
    );
    const ledgerAfter = await supplierLedger();
    expect(rials(ledgerAfter.closing) - payableBefore, 'supplier 2101 balance moved by +6M').toBe(6_000_000n);
    const paymentLine = ledgerAfter.lines.find((l) => l.journalEntryId === created.journalEntryId);
    expect(paymentLine?.partyCode).toBe(supplier.code);
    expect(paymentLine && rials(paymentLine.debit)).toBe(6_000_000n);
  });

  test('17j cheque lifecycle: register -> deposit -> clear moves notes in hand (1110) through collection (1120) to bank (1101) [E1] [#1473 S6]', async ({
    page,
  }) => {
    await loginAsTestTenant(page, '/app/cheques');
    const amount = 4_000_000n;
    expect(await apiPut(page, 'posting-rules/cheque.received.deposit/roles/cheques_receivable', { accountCode: '1110' })).toBe(204);
    expect(await apiPut(page, 'posting-rules/cheque.received.deposit/roles/cheques_in_collection', { accountCode: '1120' })).toBe(204);
    expect(await apiPut(page, 'posting-rules/cheque.received.clear/roles/cheques_in_collection', { accountCode: '1120' })).toBe(204);
    expect(await apiPut(page, 'posting-rules/cheque.received.clear/roles/bank', { accountCode: '1101' })).toBe(204);

    const accountsBefore = await apiGet<AccountBalances>(page, 'accounting/accounts');
    const created = await apiPost<{ id: number; status: string }>(page, 'cheques', {
      direction: 'received',
      chequeNumber: 'M1-CHQ-0003',
      amount: Number(amount),
      issueDate: '2024-05-04',
      dueDate: '2026-05-02',
      partyName: 'مشتری آزمون چرخه چک',
      partyCode: 'CUST-003',
      bankName: 'بانک ملت نمونه',
    });
    expect(created.status).toBe('registered');

    const deposited = await apiPost<{ status: string; events: Array<{ toStatus: string; journalEntryId: number | null }> }>(
      page,
      `cheques/${created.id}/transition`,
      { status: 'deposited', eventDate: '2026-05-02', note: 'واگذاری به بانک در آزمون M1' },
      200,
    );
    expect(deposited.status).toBe('deposited');
    const depositEntryId = deposited.events.find((e) => e.toStatus === 'deposited')?.journalEntryId;
    expect(depositEntryId, 'deposit posted a voucher').toBeTruthy();
    const depositVoucher = await journalVoucher(page, depositEntryId!);
    expect(debitOf(depositVoucher.lines, '1120'), 'deposit: notes in collection debited').toBe(amount);
    expect(creditOf(depositVoucher.lines, '1110'), 'deposit: notes in hand credited').toBe(amount);

    const accountsMid = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(balanceOf(accountsMid, '1110') - balanceOf(accountsBefore, '1110'), '1110 net zero after deposit').toBe(0n);
    expect(balanceOf(accountsMid, '1120') - balanceOf(accountsBefore, '1120'), '1120 holds cheque during collection').toBe(
      amount,
    );
    expect(balanceOf(accountsMid, '1101') - balanceOf(accountsBefore, '1101'), '1101 unmoved before clear').toBe(0n);

    const cleared = await apiPost<{ status: string; events: Array<{ toStatus: string; journalEntryId: number | null }> }>(
      page,
      `cheques/${created.id}/transition`,
      { status: 'cleared', eventDate: '2026-05-05', note: 'وصول چک در آزمون M1' },
      200,
    );
    expect(cleared.status).toBe('cleared');
    expect(cleared.events.map((e) => e.toStatus)).toEqual(['registered', 'deposited', 'cleared']);
    const clearEntryId = cleared.events.find((e) => e.toStatus === 'cleared')?.journalEntryId;
    expect(clearEntryId, 'clear posted a voucher').toBeTruthy();
    const clearVoucher = await journalVoucher(page, clearEntryId!);
    expect(debitOf(clearVoucher.lines, '1101'), 'clear: bank debited').toBe(amount);
    expect(creditOf(clearVoucher.lines, '1120'), 'clear: notes in collection credited').toBe(amount);

    const accountsAfter = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(balanceOf(accountsAfter, '1110') - balanceOf(accountsBefore, '1110'), '1110 net zero after clear').toBe(0n);
    expect(balanceOf(accountsAfter, '1120') - balanceOf(accountsBefore, '1120'), '1120 net zero after clear').toBe(0n);
    expect(balanceOf(accountsAfter, '1101') - balanceOf(accountsBefore, '1101'), '1101 up by cleared cheque').toBe(amount);
    expect(balanceOf(accountsAfter, '1201') - balanceOf(accountsBefore, '1201'), '1201 down by cleared cheque').toBe(
      -amount,
    );
  });

  // ---- Sales cycle gate (#227 T1 slice 6): quote -> order -> 2 deliveries -> 1 invoice -> partial return ------
  // One synthetic item and customer of their own; the figures are derived by hand in m1/sales-cycle-expected.ts.
  // These steps run last and alone on this tenant, so account deltas over the whole run are exact.
  const t1 = {
    itemId: 0,
    warehouseId: 0,
    orderId: 0,
    orderLineId: 0,
    delivery1Line: 0,
    delivery2Line: 0,
    invoiceId: '',
    returnId: '',
    accountsBefore: [] as Array<{ code: string; balance: number | string }>,
  };
  const availabilityOf = async (page: Page) => {
    const { data } = await apiGet<{ data: Array<{ onHand: number; reserved: number; available: number }> }>(
      page,
      `sales/availability?itemIds=${t1.itemId}`,
    );
    return data[0];
  };
  const openLayersValue = async (page: Page): Promise<bigint> => {
    const batches = await apiGet<Array<{ remainingValue: number | string }>>(
      page,
      `inventory/items/${T1_GATE.sku}/batches`,
    );
    return batches.reduce((sum, batch) => sum + BigInt(Math.round(Number(batch.remainingValue))), 0n);
  };
  const fulfilmentOf = (page: Page) =>
    apiGet<{ status: string; lines: Array<{ ordered: number; delivered: number; backorder: number }> }>(
      page,
      `sales/orders/${t1.orderId}/fulfilment`,
    );

  test('18 sales cycle: stock in two FIFO layers, quote accepted, order confirmed and reserved [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    await apiPost(page, 'parties', { code: T1_GATE.partyCode, name: 'مشتری آزمون چرخه فروش', role: 'customer' });
    const warehouse = await apiPost<{ id: number }>(page, 'inventory/warehouses', {
      name: 'انبار آزمون چرخه فروش',
      locationCode: 'T1-GATE-W',
    });
    t1.warehouseId = Number(warehouse.id);
    const item = await apiPost<{ id: number }>(page, 'inventory/items', {
      sku: T1_GATE.sku,
      barcode: T1_GATE.barcode,
      name: 'کالای آزمون چرخه فروش',
    });
    t1.itemId = Number(item.id);
    for (const [index, layer] of [T1_GATE.layer1, T1_GATE.layer2].entries()) {
      await apiPost(page, 'inventory/movements/inbound', {
        sku: T1_GATE.sku,
        quantity: layer.quantity,
        unitPurchaseCost: layer.unitCost,
        warehouseId: t1.warehouseId,
        batchNumber: `T1-L${index + 1}`,
      });
    }
    expect(await availabilityOf(page), 'ten units in, nothing reserved').toMatchObject({ onHand: 10, reserved: 0, available: 10 });
    t1.accountsBefore = await apiGet(page, 'accounting/accounts');

    const quote = await apiPost<{ id: number; totalAmount: number | string; status: string }>(page, 'sales/quotations', {
      partyCode: T1_GATE.partyCode,
      quoteDate: '2026-05-01',
      lines: [{ itemId: t1.itemId, quantity: T1_GATE.orderQuantity, unitPrice: T1_GATE.unitPrice }],
    });
    expect(rials(quote.totalAmount), '8.00 x 1,000,000').toBe(T1_GATE.quoteTotal);
    await apiPost(page, `sales/quotations/${quote.id}/status`, { status: 'SENT' });
    await apiPost(page, `sales/quotations/${quote.id}/status`, { status: 'ACCEPTED' });
    const order = await apiPost<{ id: number; status: string; quotationId: number; totalAmount: number | string; lines: Array<{ id: number }> }>(
      page,
      `sales/quotations/${quote.id}/convert`,
      { warehouseId: t1.warehouseId, orderDate: '2026-05-02' },
    );
    expect(order.quotationId, 'the order comes from the quote').toBe(quote.id);
    expect(rials(order.totalAmount), 'the order total equals the quote').toBe(T1_GATE.quoteTotal);
    t1.orderId = order.id;
    t1.orderLineId = order.lines[0].id;
    await apiPost(page, `sales/orders/${t1.orderId}/confirm`, {});
    expect(await availabilityOf(page), 'confirming reserves 8: available falls, on hand does not').toMatchObject({
      onHand: 10,
      reserved: 8,
      available: 2,
    });
  });

  test('19 sales cycle: two partial deliveries take FIFO cost and leave a backorder [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const deliver = async (quantity: number, date: string, key: string) =>
      apiPost<{ id: number; totalCost: number | string; journalEntryId: number | null; lines: Array<{ id: number; unitCost: number | string }> }>(
        page,
        `sales/orders/${t1.orderId}/deliveries`,
        { deliveryDate: date, idempotencyKey: key, lines: [{ orderLineId: t1.orderLineId, quantity }] },
        200,
      );

    const d1 = await deliver(T1_GATE.delivery1.quantity, '2026-05-04', 't1-gate-d1');
    expect(rials(d1.totalCost), '3 x 500,000 from layer 1').toBe(T1_GATE.delivery1.cost);
    t1.delivery1Line = d1.lines[0].id;
    const v1 = await journalVoucher(page, d1.journalEntryId!);
    expect(debitOf(v1.lines, '5101'), 'delivery 1 books cost of goods sold').toBe(T1_GATE.delivery1.cost);
    expect(creditOf(v1.lines, '1301'), 'and takes it out of stock').toBe(T1_GATE.delivery1.cost);
    expect(await availabilityOf(page)).toMatchObject({ onHand: 7, reserved: 5, available: 2 });

    const d2 = await deliver(T1_GATE.delivery2.quantity, '2026-05-05', 't1-gate-d2');
    expect(rials(d2.totalCost), '1 x 500,000 + 3 x 700,000').toBe(T1_GATE.delivery2.cost);
    expect(rials(d2.lines[0].unitCost), 'a unit of delivery 2 costs 650,000').toBe(T1_GATE.delivery2.unitCost);
    t1.delivery2Line = d2.lines[0].id;
    const v2 = await journalVoucher(page, d2.journalEntryId!);
    expect(debitOf(v2.lines, '5101')).toBe(T1_GATE.delivery2.cost);
    expect(creditOf(v2.lines, '1301')).toBe(T1_GATE.delivery2.cost);
    expect(await availabilityOf(page)).toMatchObject({ onHand: 3, reserved: 1, available: 2 });

    const fulfilment = await fulfilmentOf(page);
    expect(fulfilment.status, 'partly delivered').toBe('PARTIAL');
    expect(fulfilment.lines[0]).toMatchObject({ ordered: 8, delivered: 7, backorder: 1 });
    const backorders = await apiGet<{ data: Array<{ orderId: number; backorder: number }> }>(page, 'sales/backorders');
    expect(backorders.data.find((row) => row.orderId === t1.orderId)?.backorder, 'one unit on backorder').toBe(1);
    expect(await openLayersValue(page), '3 units of layer 2 are left').toBe(2_100_000n);
  });

  test('20 sales cycle: one invoice bills both deliveries, revenue and VAT only [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const invoice = await apiPost<{ invoiceId: string; partyCode: string; totalAmount: number | string; totalTax: number | string; finalPayable: number | string; lines: unknown[] }>(
      page,
      'sales/invoices/from-deliveries',
      {
        invoiceDate: '2026-05-06',
        idempotencyKey: 't1-gate-inv',
        deliveryLines: [
          { deliveryLineId: t1.delivery1Line, quantity: T1_GATE.delivery1.quantity },
          { deliveryLineId: t1.delivery2Line, quantity: T1_GATE.delivery2.quantity },
        ],
      },
    );
    t1.invoiceId = invoice.invoiceId;
    expect(invoice.partyCode).toBe(T1_GATE.partyCode);
    expect(rials(invoice.totalAmount), '7 x 1,000,000').toBe(T1_GATE.invoice.net);
    expect(rials(invoice.totalTax), 'VAT 10%').toBe(T1_GATE.invoice.vat);
    expect(rials(invoice.finalPayable)).toBe(T1_GATE.invoice.payable);

    const posted = await waitForInvoice(page, t1.invoiceId);
    expect(rials(posted.finalPayable)).toBe(T1_GATE.invoice.payable);
    const voucher = await journalVoucher(page, posted.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `T1 invoice: ${voucherLineText(voucher)}` });
    expect(debitOf(voucher.lines, '1201'), 'receivable').toBe(T1_GATE.invoice.payable);
    expect(creditOf(voucher.lines, '4101'), 'revenue').toBe(T1_GATE.invoice.net);
    expect(creditOf(voucher.lines, '2201'), 'output VAT').toBe(T1_GATE.invoice.vat);
    expect(debitOf(voucher.lines, '5101') + creditOf(voucher.lines, '1301'), 'the invoice books no cost or stock again').toBe(0n);
    expect(await availabilityOf(page), 'invoicing does not move stock').toMatchObject({ onHand: 3 });
    const invoicing = await apiGet<{ status: string; lines: Array<{ delivered: number; invoiced: number; remaining: number }> }>(
      page,
      `sales/orders/${t1.orderId}/invoicing`,
    );
    expect(invoicing.lines[0]).toMatchObject({ delivered: 7, invoiced: 7 });
    const again = await apiPost<{ invoiceId: string; replayed: boolean }>(
      page,
      'sales/invoices/from-deliveries',
      {
        invoiceDate: '2026-05-06',
        idempotencyKey: 't1-gate-inv',
        deliveryLines: [
          { deliveryLineId: t1.delivery1Line, quantity: T1_GATE.delivery1.quantity },
          { deliveryLineId: t1.delivery2Line, quantity: T1_GATE.delivery2.quantity },
        ],
      },
    );
    expect(again.replayed && again.invoiceId === t1.invoiceId, 'the same key returns the same invoice').toBe(true);
  });

  test('21 sales cycle: partial return of 2 units credits the customer and restocks at cost [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const returned = await apiPost<{ id: string; finalPayable: number | string; relatedInvoiceId: string }>(
      page,
      `sales/invoices/${t1.invoiceId}/returns`,
      {
        returnDate: '2026-05-10',
        idempotencyKey: 't1-gate-ret',
        lines: [{ deliveryLineId: t1.delivery2Line, quantity: T1_GATE.salesReturn.quantity }],
      },
    );
    t1.returnId = returned.id;
    expect(returned.relatedInvoiceId).toBe(t1.invoiceId);
    expect(rials(returned.finalPayable), '2 x 1,000,000 + 10% VAT').toBe(T1_GATE.salesReturn.payable);

    const posted = await waitForInvoice(page, t1.returnId);
    const voucher = await journalVoucher(page, posted.journalEntryId!);
    test.info().annotations.push({ type: 'voucher', description: `T1 return: ${voucherLineText(voucher)}` });
    expect(creditOf(voucher.lines, '1201'), 'credit note credits the receivable').toBe(T1_GATE.salesReturn.payable);
    expect(debitOf(voucher.lines, '4101'), 'revenue reversed').toBe(T1_GATE.salesReturn.net);
    expect(debitOf(voucher.lines, '2201'), 'VAT reversed').toBe(T1_GATE.salesReturn.vat);
    expect(await availabilityOf(page), 'two units back on the shelf').toMatchObject({ onHand: T1_GATE.finalOnHand });

    const tooMuch = await page.request.post(`/api/backend/enterprise-hub/sales/invoices/${t1.invoiceId}/returns`, {
      headers: { Authorization: `Bearer ${await sessionToken(page)}` },
      data: { returnDate: '2026-05-11', lines: [{ deliveryLineId: t1.delivery2Line, quantity: 3 }] },
    });
    expect(tooMuch.status(), 'only 2 of the 4 are still returnable: 3 is refused with 409').toBe(409);
  });

  test('22 sales cycle: ledger, stock and customer balance match the hand numbers [E1]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const after = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const moved = (code: string) => balanceOf(after, code) - balanceOf(t1.accountsBefore, code);
    expect(moved('1201'), 'receivables up by 7,700,000 - 2,200,000').toBe(T1_GATE.customerBalance);
    expect(moved('4101'), 'revenue (credit) 7,000,000 - 2,000,000').toBe(-(T1_GATE.invoice.net - T1_GATE.salesReturn.net));
    expect(moved('2201'), 'VAT payable (credit) 700,000 - 200,000').toBe(-(T1_GATE.invoice.vat - T1_GATE.salesReturn.vat));
    expect(moved('5101'), 'cost of goods sold 1,500,000 + 2,600,000 - 1,300,000').toBe(T1_GATE.netCogs);
    expect(moved('1301'), 'stock account down by the same cost').toBe(-T1_GATE.netCogs);

    expect(await availabilityOf(page), 'stock: 10 in, 7 out, 2 back; 1 still reserved').toMatchObject({
      onHand: T1_GATE.finalOnHand,
      reserved: 1,
      available: 4,
    });
    expect(await openLayersValue(page), 'FIFO layers: 3 x 700,000 + 2 x 650,000').toBe(T1_GATE.finalStockValue);

    const ledger = await apiGet<{ closing: number | string }>(
      page,
      `accounting/reports/ledger?accountCode=1201&partyCode=${T1_GATE.partyCode}&from=2026-03-21&to=2027-03-20`,
    );
    expect(rials(ledger.closing), 'the customer owes 5,500,000 in the party ledger').toBe(T1_GATE.customerBalance);
  });

  /**
   * Cell text of the first sheet of an XLSX download, row by row. The ageing report has no JSON route (only
   * `reports/export/ageing`, XLSX or PDF), so the gate reads the workbook the server writes: a zip with
   * `xl/worksheets/sheet1.xml`, text cells inline (`t="inlineStr"`), amounts as plain decimals in `<v>`.
   */
  const xlsxRows = (workbook: Buffer): string[][] => {
    const end = workbook.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(end, 'the download is a zip (end-of-central-directory record found)').toBeGreaterThanOrEqual(0);
    const entries = workbook.readUInt16LE(end + 10);
    let cursor = workbook.readUInt32LE(end + 16);
    let sheet: string | null = null;
    for (let i = 0; i < entries; i += 1) {
      const method = workbook.readUInt16LE(cursor + 10);
      const packed = workbook.readUInt32LE(cursor + 20);
      const nameLength = workbook.readUInt16LE(cursor + 28);
      const extraLength = workbook.readUInt16LE(cursor + 30);
      const commentLength = workbook.readUInt16LE(cursor + 32);
      const localOffset = workbook.readUInt32LE(cursor + 42);
      const name = workbook.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      cursor += 46 + nameLength + extraLength + commentLength;
      if (name !== 'xl/worksheets/sheet1.xml') continue;
      const dataStart = localOffset + 30 + workbook.readUInt16LE(localOffset + 26) + workbook.readUInt16LE(localOffset + 28);
      const data = workbook.subarray(dataStart, dataStart + packed);
      expect([0, 8], `sheet1.xml uses stored or deflate (method ${method})`).toContain(method);
      sheet = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    expect(sheet, 'the workbook has xl/worksheets/sheet1.xml').not.toBeNull();
    const unescape = (text: string): string =>
      text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    const columnIndex = (reference: string): number =>
      [...reference.replace(/\d+/g, '')].reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    return [...sheet!.matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map((row) => {
      const cells: string[] = [];
      for (const cell of row[1].matchAll(/<c r="([A-Z]+\d+)"[^>]*>(.*?)<\/c>/gs)) {
        const text = /<t[^>]*>(.*?)<\/t>/s.exec(cell[2]) ?? /<v>(.*?)<\/v>/s.exec(cell[2]);
        cells[columnIndex(cell[1])] = unescape(text?.[1] ?? '');
      }
      return Array.from(cells, (value) => value ?? '');
    });
  };

  test('22a sales cycle: receivable ageing puts the open invoice in the right bucket with the exact outstanding amount [E1] [#1473 S3]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    // The invoice line of the customer's own ledger fixes the age: the ageing counts days from the ledger date
    // of the line, so the expected bucket is derived from that date, not from the date the request carried.
    const ledger = await apiGet<{ lines: Array<{ date: string; debit: number | string; credit: number | string }> }>(
      page,
      `accounting/reports/ledger?accountCode=1201&partyCode=${T1_GATE.partyCode}&from=2026-01-01&to=2026-12-31`,
    );
    const invoiceLine = ledger.lines.find((l) => rials(l.debit) === T1_GATE.invoice.payable);
    expect(invoiceLine, 'the 7,700,000 invoice is on the customer ledger').toBeTruthy();
    const asOf = '2026-06-15';
    const ageDays = Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${invoiceLine!.date.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
    // Edges 30,60,90 give buckets 0-30, 31-60, 61-90, 91+.
    const bucket = [30, 60, 90].findIndex((edge) => ageDays <= edge);
    expect(bucket, `the invoice is ${ageDays} days old at ${asOf}: inside the 31-60 day bucket`).toBe(1);
    const response = await page.request.get(
      `/api/backend/enterprise-hub/accounting/reports/export/ageing?side=receivable&partyCode=${T1_GATE.partyCode}&to=${asOf}&edges=30,60,90&format=xlsx`,
      { headers: { Authorization: `Bearer ${await sessionToken(page)}` } },
    );
    expect(response.status(), 'GET reports/export/ageing').toBe(200);
    expect(response.headers()['content-type'] ?? '', 'an XLSX workbook').toContain('spreadsheetml');
    const rows = xlsxRows(Buffer.from(await response.body()));
    // Columns: account, name, party, oldest open day, 4 buckets, advance received, balance.
    const row = rows.find((cells) => cells[0] === '1201' && cells[2] === T1_GATE.partyCode);
    expect(row, `the ageing lists 1201 / ${T1_GATE.partyCode}`).toBeTruthy();
    const amounts = row!.slice(4, 8).map((cell) => rials(cell));
    // 7,700,000 billed on 05-06, less the 2,200,000 credit note of 05-10 that settles the oldest open item.
    expect(amounts, 'the open 5,500,000 is in the 31-60 day bucket only').toEqual(
      [0n, 1, 2, 3].map((index) => (index === bucket ? T1_GATE.customerBalance : 0n)),
    );
    expect(rials(row![8]), 'no unapplied advance').toBe(0n);
    expect(rials(row![9]), 'balance equals the party ledger closing').toBe(T1_GATE.customerBalance);
    const totals = rows.find((cells) => cells[1] === 'جمع');
    expect(totals && rials(totals[9]), 'the total row is the same single customer').toBe(T1_GATE.customerBalance);
    expect(rows.filter((cells) => cells[0] === '1201'), 'only that customer was asked for').toHaveLength(1);
  });

  // ---- Purchase cycle gate (#227 T2): PO -> 2 receipts -> invoice with a price difference -> late freight ----
  // Hand numbers in m1/purchase-cycle-expected.ts. The purchasing API counts in hundredths ("minor units").
  const t2 = {
    warehouseId: 0,
    itemId: 0,
    orderId: '',
    orderLineId: '',
    receipt1: { id: '', lineId: '' },
    receipt2: { id: '', lineId: '' },
    /** Journal entries of the S4 run, kept for the GL-to-FIFO reconciliation (step 27a). */
    entries: { receipt1: 0, receipt2: 0, sale: 0, landed: 0 },
    accountsBefore: [] as Array<{ code: string; balance: number | string }>,
  };
  const PURCHASING = 'inventory/purchasing';
  /** Whole rials of a minor-unit string such as "300000000". */
  const fromMinor = (text: string): bigint => {
    const value = BigInt(text);
    expect(value % 100n, `${text} is whole rials`).toBe(0n);
    return value / 100n;
  };
  /** Non-zero amounts of one side of a voucher, ascending, whatever the account codes are. */
  const sideAmounts = (lines: VoucherLine[], side: 'debit' | 'credit'): bigint[] =>
    lines
      .map((l) => rials(l[side]))
      .filter((amount) => amount !== 0n)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const layersOf = (page: Page) =>
    apiGet<Array<{ quantityRemaining: number; unitPurchaseCost: number; remainingValue: number }>>(
      page,
      `inventory/items/${T2_GATE.sku}/batches`,
    );

  test('23 purchase cycle: supplier, item, tolerance setting and an approved order [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    await apiPost(page, 'parties', { code: T2_GATE.supplierCode, name: 'تأمین‌کننده آزمون چرخه خرید', role: 'supplier' });
    const warehouse = await apiPost<{ id: number }>(page, 'inventory/warehouses', {
      name: 'انبار آزمون چرخه خرید',
      locationCode: 'T2-GATE-W',
    });
    t2.warehouseId = Number(warehouse.id);
    const item = await apiPost<{ id: number }>(page, 'inventory/items', {
      sku: T2_GATE.sku,
      barcode: T2_GATE.barcode,
      name: 'کالای آزمون چرخه خرید',
    });
    t2.itemId = Number(item.id);
    expect(await apiPut(page, `${PURCHASING}/settings`, { priceToleranceBp: 500 })).toBe(200);
    const settings = await apiGet<{ priceToleranceBp: number }>(page, `${PURCHASING}/settings`);
    expect(settings.priceToleranceBp, 'a price difference of up to 5% is accepted without a reviewer').toBe(500);
    t2.accountsBefore = await apiGet(page, 'accounting/accounts');

    const order = await apiPost<{ id: string; status: string; lines: Array<{ id: string }> }>(page, `${PURCHASING}/orders`, {
      supplierCode: T2_GATE.supplierCode,
      warehouseId: t2.warehouseId,
      orderDate: '2026-05-01',
      lines: [{ sku: T2_GATE.sku, quantity: T2_GATE.orderQuantity, unitPrice: T2_GATE.unitPrice }],
    });
    t2.orderId = order.id;
    t2.orderLineId = order.lines[0].id;
    const approved = await apiPost<{ status: string }>(page, `${PURCHASING}/orders/${t2.orderId}/approve`, {});
    expect(approved.status).toBe('APPROVED');
  });

  test('24 purchase cycle: receipt 1 of 60 units, then 20 sold from its FIFO layer [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const receipt = await apiPost<{ id: string; totalValue: string; journalEntryId: string; lines: Array<{ id: string; unitCost: string }> }>(
      page,
      `${PURCHASING}/orders/${t2.orderId}/receipts`,
      {
        receivedAt: '2026-05-03T09:00:00.000Z',
        idempotencyKey: 't2-gate-r1',
        lines: [{ orderLineId: t2.orderLineId, quantity: T2_GATE.receipt1.quantity }],
      },
    );
    t2.receipt1 = { id: receipt.id, lineId: receipt.lines[0].id };
    t2.entries.receipt1 = Number(receipt.journalEntryId);
    expect(fromMinor(receipt.totalValue), '60 x 50,000').toBe(T2_GATE.receipt1.value);
    const voucher = await journalVoucher(page, Number(receipt.journalEntryId));
    expect(debitOf(voucher.lines, '1301'), 'stock in at the order price').toBe(T2_GATE.receipt1.value);
    expect(sideAmounts(voucher.lines, 'credit'), 'goods received not invoiced').toEqual([T2_GATE.receipt1.value]);

    // Sell 20 units through the sales cycle so the delivery books their cost from layer 1.
    const sale = await apiPost<{ id: number; lines: Array<{ id: number }> }>(page, 'sales/orders', {
      partyCode: T1_GATE.partyCode,
      warehouseId: t2.warehouseId,
      orderDate: '2026-05-03',
      lines: [{ itemId: t2.itemId, quantity: T2_GATE.sale.quantity, unitPrice: T2_GATE.sale.unitPrice }],
    });
    await apiPost(page, `sales/orders/${sale.id}/confirm`, {});
    const delivery = await apiPost<{ totalCost: number | string; journalEntryId: number | null }>(
      page,
      `sales/orders/${sale.id}/deliveries`,
      {
        deliveryDate: '2026-05-03',
        idempotencyKey: 't2-gate-sale',
        lines: [{ orderLineId: sale.lines[0].id, quantity: T2_GATE.sale.quantity }],
      },
      200,
    );
    expect(rials(delivery.totalCost), '20 x 50,000 from layer 1').toBe(T2_GATE.sale.cost);
    t2.entries.sale = Number(delivery.journalEntryId);
    const [layer] = await layersOf(page);
    expect(layer, 'layer 1 keeps 40 of its 60 units').toMatchObject({ quantityRemaining: 40, unitPurchaseCost: 50_000 });
  });

  test('25 purchase cycle: receipt 2 of 40 units opens a second layer; the order is fully received [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const receipt = await apiPost<{ id: string; totalValue: string; journalEntryId: string; lines: Array<{ id: string }> }>(
      page,
      `${PURCHASING}/orders/${t2.orderId}/receipts`,
      {
        receivedAt: '2026-05-04T09:00:00.000Z',
        idempotencyKey: 't2-gate-r2',
        lines: [{ orderLineId: t2.orderLineId, quantity: T2_GATE.receipt2.quantity }],
      },
    );
    t2.receipt2 = { id: receipt.id, lineId: receipt.lines[0].id };
    t2.entries.receipt2 = Number(receipt.journalEntryId);
    expect(fromMinor(receipt.totalValue), '40 x 50,000').toBe(T2_GATE.receipt2.value);
    const order = await apiGet<{ lines: Array<{ receivedQuantity: string }> }>(page, `${PURCHASING}/orders/${t2.orderId}`);
    expect(order.lines[0].receivedQuantity, '100.00 received in two parts').toBe('10000');
    const layers = await layersOf(page);
    expect(layers.map((l) => [l.quantityRemaining, l.unitPurchaseCost])).toEqual([
      [40, 50_000],
      [40, 50_000],
    ]);
  });

  test('26 purchase cycle: invoice with a 2% price difference posts the variance; a mismatch is held [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const invoice = await apiPost<{
      id: string;
      status: string;
      subtotal: string;
      vat: string;
      total: string;
      lines: Array<{ matchStatus: string; priceDifference: string }>;
    }>(page, `${PURCHASING}/orders/${t2.orderId}/invoices`, {
      supplierRef: 'T2-GATE-SUP-INV-1',
      invoiceDate: '2026-05-06',
      vat: '50600000',
      lines: [
        { receiptLineId: t2.receipt1.lineId, quantity: T2_GATE.receipt1.quantity, unitPrice: T2_GATE.invoice.receipt1UnitPrice },
        { receiptLineId: t2.receipt2.lineId, quantity: T2_GATE.receipt2.quantity, unitPrice: T2_GATE.invoice.receipt2UnitPrice },
      ],
    });
    expect(invoice.status, 'inside the tolerance: matched without a reviewer').toBe('MATCHED');
    expect(invoice.lines.map((l) => fromMinor(l.priceDifference)), 'the 2% is on receipt 1 only').toEqual([T2_GATE.invoice.variance, 0n]);
    expect(fromMinor(invoice.subtotal)).toBe(T2_GATE.invoice.subtotal);
    expect(fromMinor(invoice.total)).toBe(T2_GATE.invoice.payable);

    const posted = await apiPost<{ status: string; journalEntryId: string }>(page, `${PURCHASING}/invoices/${invoice.id}/post`, {});
    expect(posted.status).toBe('POSTED');
    const voucher = await journalVoucher(page, Number(posted.journalEntryId));
    test.info().annotations.push({ type: 'voucher', description: `T2 invoice: ${voucherLineText(voucher)}` });
    expect(sideAmounts(voucher.lines, 'debit'), 'GRNI 5,000,000, variance 60,000, VAT 506,000').toEqual([
      T2_GATE.invoice.variance,
      T2_GATE.invoice.vat,
      T2_GATE.invoice.grni,
    ]);
    expect(creditOf(voucher.lines, '2101'), 'supplier payable').toBe(T2_GATE.invoice.payable);

    // A second bill for a unit that was already invoiced does not match: held, not postable, and the creator cannot accept it.
    const held = await apiPost<{ id: string; status: string }>(page, `${PURCHASING}/orders/${t2.orderId}/invoices`, {
      supplierRef: 'T2-GATE-SUP-INV-2',
      invoiceDate: '2026-05-07',
      lines: [{ receiptLineId: t2.receipt2.lineId, quantity: '100', unitPrice: T2_GATE.invoice.receipt2UnitPrice }],
    });
    expect(held.status, 'more than was received and not yet invoiced').toBe('HELD');
    await apiPost(page, `${PURCHASING}/invoices/${held.id}/post`, {}, 409);
    await apiPost(page, `${PURCHASING}/invoices/${held.id}/accept`, { note: 'checked with the supplier' }, 403);
  });

  test('27 purchase cycle: late freight splits between the FIFO layer and cost of goods sold [E2]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    const landed = await apiPost<{
      inventoryAmount: string;
      cogsAmount: string;
      journalEntryId: string;
      allocations: Array<{ toInventory: string; toCogs: string }>;
    }>(page, `${PURCHASING}/receipts/${t2.receipt1.id}/landed-costs`, {
      category: 'FREIGHT',
      amount: `${T2_GATE.freight.amount * 100n}`,
      basis: 'VALUE',
      date: '2026-05-09',
      supplierCode: T2_GATE.supplierCode,
      reference: 'T2-GATE-WAYBILL-1',
      idempotencyKey: 't2-gate-freight',
    });
    expect(fromMinor(landed.inventoryAmount), '40 of 60 units are still on hand').toBe(T2_GATE.freight.toInventory);
    expect(fromMinor(landed.cogsAmount), '20 of 60 units were already sold').toBe(T2_GATE.freight.toCogs);
    t2.entries.landed = Number(landed.journalEntryId);
    const voucher = await journalVoucher(page, Number(landed.journalEntryId));
    expect(debitOf(voucher.lines, '1301'), 'into stock').toBe(T2_GATE.freight.toInventory);
    expect(debitOf(voucher.lines, '5101'), 'into cost of goods sold').toBe(T2_GATE.freight.toCogs);
    expect(creditOf(voucher.lines, '2101'), 'owed to the supplier').toBe(T2_GATE.freight.amount);

    const layers = await layersOf(page);
    expect(layers.map((l) => [l.quantityRemaining, l.unitPurchaseCost, BigInt(Math.round(l.remainingValue))])).toEqual([
      [T2_GATE.layer1.quantity, T2_GATE.layer1.unitCost, T2_GATE.layer1.value],
      [T2_GATE.layer2.quantity, T2_GATE.layer2.unitCost, T2_GATE.layer2.value],
    ]);

    const after = await apiGet<Array<{ code: string; balance: number | string }>>(page, 'accounting/accounts');
    const moved = (code: string) => balanceOf(after, code) - balanceOf(t2.accountsBefore, code);
    expect(moved('1301'), 'stock 3,000,000 + 2,000,000 - 1,000,000 + 600,000 = the two layers').toBe(T2_GATE.stockDelta);
    expect(moved('5101'), 'cost of goods sold 1,000,000 + 300,000').toBe(T2_GATE.cogsDelta);
    expect(moved('2101'), 'payable (credit) 5,566,000 + 900,000').toBe(T2_GATE.payableDelta);
  });

  test('27a purchase cycle: stock 1301 per voucher reconciles to the FIFO layer values the receipts created [E2] [#1473 S4]', async ({ page }) => {
    await loginAsTestTenant(page, '/app/invoicing');
    for (const [name, id] of Object.entries(t2.entries)) {
      expect(Number.isInteger(id) && id > 0, `S4 ${name} posted a voucher`).toBe(true);
    }
    const stockIn = async (id: number): Promise<bigint> => {
      const voucher = await journalVoucher(page, id);
      expect(creditOf(voucher.lines, '1301'), `voucher ${id}: stock is only debited here`).toBe(0n);
      return debitOf(voucher.lines, '1301');
    };
    // What the two goods receipts and the late freight put into stock, read from their own vouchers.
    const receipt1 = await stockIn(t2.entries.receipt1);
    const receipt2 = await stockIn(t2.entries.receipt2);
    const freight = await stockIn(t2.entries.landed);
    expect(receipt1, 'receipt 1: 60 x 50,000').toBe(T2_GATE.receipt1.value);
    expect(receipt2, 'receipt 2: 40 x 50,000').toBe(T2_GATE.receipt2.value);
    expect(freight, 'freight capitalised into stock').toBe(T2_GATE.freight.toInventory);
    // What the one sale took out of stock (FIFO cost of the 20 units).
    const saleVoucher = await journalVoucher(page, t2.entries.sale);
    const stockOut = creditOf(saleVoucher.lines, '1301');
    expect(stockOut, 'sale: 20 x 50,000 out of stock').toBe(T2_GATE.sale.cost);

    // The FIFO side: the open layers of the item, read through the inventory API.
    const layers = await layersOf(page);
    expect(layers, 'two layers, one per receipt').toHaveLength(2);
    const layerValue = layers.reduce((sum, layer) => sum + rials(layer.remainingValue), 0n);
    expect(
      receipt1 + receipt2 + freight - stockOut,
      'GL: 1301 debits of the receipts and freight less the sale equal the open FIFO layer value',
    ).toBe(layerValue);
    // And the account itself moved by the same amount over the whole S4 run (nothing else posts to 1301 here).
    const accounts = await apiGet<AccountBalances>(page, 'accounting/accounts');
    expect(
      balanceOf(accounts, '1301') - balanceOf(t2.accountsBefore, '1301'),
      'GL: the 1301 account movement of the S4 run equals the open FIFO layer value',
    ).toBe(layerValue);
    expect(layerValue, 'and both equal the hand number 3,000,000 + 2,000,000 - 1,000,000 + 600,000').toBe(T2_GATE.stockDelta);
  });
});
