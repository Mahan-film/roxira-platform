import { strict as assert } from "node:assert";
import { test } from "node:test";

import { buildReturnBody, emptyReturnLine, isValidQuantity, validateReturnForm } from "./sales-returns-ui.ts";

const invoiceId = "0b7e8f5a-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
const form = { invoiceId, returnDate: "2026-11-21", lines: [{ deliveryLineId: "12", quantity: "2.5" }] };

test("isValidQuantity accepts positive values with up to two decimals", () => {
  assert.equal(isValidQuantity("2"), true);
  assert.equal(isValidQuantity("2.55"), true);
  assert.equal(isValidQuantity("۲٫۵"), true);
  assert.equal(isValidQuantity("2.555"), false);
  assert.equal(isValidQuantity("0"), false);
  assert.equal(isValidQuantity("-1"), false);
  assert.equal(isValidQuantity(""), false);
});

test("a complete form validates", () => {
  assert.equal(validateReturnForm(form), null);
});

test("invoice id, date and lines are required", () => {
  assert.ok(validateReturnForm({ ...form, invoiceId: "12" }));
  assert.ok(validateReturnForm({ ...form, returnDate: "" }));
  assert.ok(validateReturnForm({ ...form, lines: [] }));
  assert.ok(validateReturnForm({ ...form, lines: [emptyReturnLine()] }));
});

test("a delivery line may appear only once", () => {
  assert.ok(validateReturnForm({ ...form, lines: [form.lines[0], { deliveryLineId: "۱۲", quantity: "1" }] }));
});

test("buildReturnBody converts the line id to a number and passes the idempotency key", () => {
  const body = buildReturnBody({ ...form, lines: [{ deliveryLineId: "۱۲", quantity: "۲٫۵" }] }, "key-1");
  assert.deepEqual(body, { returnDate: "2026-11-21", idempotencyKey: "key-1", lines: [{ deliveryLineId: 12, quantity: "2.5" }] });
});
