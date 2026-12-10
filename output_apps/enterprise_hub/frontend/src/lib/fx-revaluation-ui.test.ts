import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  asciiDigits,
  buildRevaluationBody,
  emptyRow,
  itemTypeLabel,
  netImpactLabel,
  validateRevaluationForm,
} from "./fx-revaluation-ui.ts";

const row = { ...emptyRow(), accountCode: "1012", accountName: "بانک ارزی", foreignAmountMinor: "100000", bookValueRialMinor: "5000000000" };
const form = { period: "1405-08", date: "2026-11-21", rows: [row] };

test("asciiDigits converts Persian and Arabic-Indic digits", () => {
  assert.equal(asciiDigits("۱۴۰۵-۰۸"), "1405-08");
  assert.equal(asciiDigits("٩٨"), "98");
});

test("a complete form validates", () => {
  assert.equal(validateRevaluationForm(form), null);
  assert.equal(validateRevaluationForm({ ...form, period: "۱۴۰۵-۰۸" }), null);
});

test("period, date and row count are checked", () => {
  assert.ok(validateRevaluationForm({ ...form, period: "1405-13" }));
  assert.ok(validateRevaluationForm({ ...form, date: "2026-02-30" }));
  assert.ok(validateRevaluationForm({ ...form, rows: [] }));
  assert.ok(validateRevaluationForm({ ...form, rows: Array.from({ length: 101 }, (_, i) => ({ ...row, accountCode: `A${i}1` })) }));
});

test("row fields follow the backend patterns", () => {
  assert.ok(validateRevaluationForm({ ...form, rows: [{ ...row, accountCode: "1" }] }));
  assert.ok(validateRevaluationForm({ ...form, rows: [{ ...row, accountName: " " }] }));
  assert.ok(validateRevaluationForm({ ...form, rows: [{ ...row, foreignAmountMinor: "-5" }] }));
  assert.ok(validateRevaluationForm({ ...form, rows: [{ ...row, bookValueRialMinor: "1.234" }] }));
  assert.ok(validateRevaluationForm({ ...form, rows: [{ ...row, rateRialPerUnit: "0" }] }));
  assert.equal(validateRevaluationForm({ ...form, rows: [{ ...row, rateRialPerUnit: "920000" }] }), null);
});

test("the same account and currency twice is rejected, a different currency is fine", () => {
  assert.ok(validateRevaluationForm({ ...form, rows: [row, { ...row }] }));
  assert.equal(validateRevaluationForm({ ...form, rows: [row, { ...row, currency: "EUR" }] }), null);
});

test("the book value is typed in rial and sent in minor units", () => {
  const body = buildRevaluationBody({ ...form, rows: [{ ...row, bookValueRialMinor: "50,000.5" }] });
  assert.equal(body.balances[0].bookValueRialMinor, "5000050");
});

test("buildRevaluationBody omits an empty rate and a false liability flag", () => {
  const body = buildRevaluationBody({ ...form, rows: [row, { ...row, currency: "EUR", rateRialPerUnit: "۱۰۰۰", isLiability: true }] });
  assert.ok(!("rateRialPerUnit" in body.balances[0]));
  assert.ok(!("isLiability" in body.balances[0]));
  assert.equal(body.balances[1].rateRialPerUnit, "1000");
  assert.equal(body.balances[1].isLiability, true);
});

test("labels are Persian and BigInt-safe", () => {
  assert.equal(itemTypeLabel("gain"), "سود تسعیر");
  assert.equal(netImpactLabel("12345678901234567890"), "سود خالص تسعیر");
  assert.equal(netImpactLabel("-1"), "زیان خالص تسعیر");
  assert.equal(netImpactLabel("0"), "بدون اثر خالص");
  assert.equal(netImpactLabel("abc"), "بدون اثر خالص");
});
