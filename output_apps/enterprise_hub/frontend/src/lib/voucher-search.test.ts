import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  buildVoucherQuery,
  countActiveVoucherFilters,
  EMPTY_VOUCHER_FILTERS,
  isValidAmountInput,
  normalizeAmountInput,
} from "./voucher-search.ts";

test("normalizeAmountInput converts Persian/Arabic digits and strips separators", () => {
  assert.equal(normalizeAmountInput(" ۵٬۰۰۰٬۰۰۰ "), "5000000");
  assert.equal(normalizeAmountInput("1,250.50"), "1250.50");
  assert.equal(normalizeAmountInput("١٢٣٤"), "1234");
});

test("isValidAmountInput accepts empty and valid amounts and rejects malformed input", () => {
  assert.equal(isValidAmountInput(""), true);
  assert.equal(isValidAmountInput("۵۰۰۰۰۰۰"), true);
  assert.equal(isValidAmountInput("120.5"), true);
  assert.equal(isValidAmountInput("-100"), false);
  assert.equal(isValidAmountInput("abc"), false);
  assert.equal(isValidAmountInput("12.345"), false);
});

test("buildVoucherQuery maps all QueryJournalEntryDto fields and omits empty ones", () => {
  const query = buildVoucherQuery(
    {
      entryNumber: " V-101 ",
      text: " اجاره ",
      status: "POSTED" as never,
      fromDate: "2026-03-21",
      toDate: "2026-04-20",
      accountCode: " 1101 ",
      partyCode: " P-01 ",
      minAmount: "۱٬۰۰۰٬۰۰۰",
      maxAmount: "۵٬۰۰۰٬۰۰۰",
    },
    2,
    10,
  );
  assert.deepEqual(query, {
    page: 2,
    limit: 10,
    entryNumber: "V-101",
    text: "اجاره",
    status: "POSTED",
    fromDate: "2026-03-21",
    toDate: "2026-04-20",
    accountCode: "1101",
    partyCode: "P-01",
    minAmount: "1000000",
    maxAmount: "5000000",
  });
});

test("buildVoucherQuery omits invalid amounts and counts active filters", () => {
  const filters = {
    ...EMPTY_VOUCHER_FILTERS,
    text: "فروش",
    minAmount: "not-a-number",
  };
  const query = buildVoucherQuery(filters, 1, 10);
  assert.deepEqual(query, { page: 1, limit: 10, text: "فروش" });
  assert.equal(countActiveVoucherFilters(EMPTY_VOUCHER_FILTERS), 0);
  assert.equal(countActiveVoucherFilters(filters), 2);
});
