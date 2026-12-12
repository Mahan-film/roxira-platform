import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  buildInvoiceFromDeliveryPayload,
  formatBackordersError,
  isValidDeliveryInvoiceQty,
} from "./sales-backorders-ui.ts";

const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");

test("isValidDeliveryInvoiceQty handles Persian digits and 2-decimal limit", () => {
  assert.equal(isValidDeliveryInvoiceQty("۲٫۵"), true);
  assert.equal(isValidDeliveryInvoiceQty("10.25"), true);
  assert.equal(isValidDeliveryInvoiceQty("1.234"), false);
  assert.equal(isValidDeliveryInvoiceQty("0"), false);
});

test("buildInvoiceFromDeliveryPayload validates date, remaining qty, and idempotency key", () => {
  const okRes = buildInvoiceFromDeliveryPayload({
    invoiceDate: "2026-04-10",
    idempotencyKey: "inv-del-1",
    lines: [
      { deliveryLineId: 11, sku: "SKU-1", deliveredQty: 5, quantity: "۲٫۵" },
      { deliveryLineId: 12, sku: "SKU-2", deliveredQty: 3, quantity: "0" },
    ],
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.deepEqual(okRes.payload, {
      invoiceDate: "2026-04-10",
      idempotencyKey: "inv-del-1",
      deliveryLines: [{ deliveryLineId: 11, quantity: "2.5" }],
    });
  }

  const overRes = buildInvoiceFromDeliveryPayload({
    invoiceDate: "2026-04-10",
    lines: [{ deliveryLineId: 11, sku: "SKU-1", deliveredQty: 5, quantity: "6" }],
  });
  assert.equal(overRes.ok, false);

  const badDate = buildInvoiceFromDeliveryPayload({
    invoiceDate: "",
    lines: [{ deliveryLineId: 11, sku: "SKU-1", deliveredQty: 5, quantity: "1" }],
  });
  assert.equal(badDate.ok, false);
});

test("formatBackordersError maps HTTP 423 and 409 to Persian messages", () => {
  assert.match(formatBackordersError(423), /دوره مالی قفل/);
  assert.match(formatBackordersError(409), /باقی‌مانده/);
  assert.equal(formatBackordersError(423, "دوره قفل شده"), "دوره قفل شده");
});

test("backorders panel and invoice-from-delivery drawer use logical CSS and testids", () => {
  const files = [
    "src/components/sales/backorders-panel.tsx",
    "src/components/sales/invoice-from-delivery-drawer.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(resolve(FRONTEND_ROOT, rel), "utf8");
    assert.equal(
      /\b(ml-|mr-|pl-|pr-|text-left|text-right|right-3|left-3)\b/.test(src),
      false,
      `${rel} contains physical CSS class`,
    );
  }
  const backordersSrc = readFileSync(resolve(FRONTEND_ROOT, files[0]), "utf8");
  assert.ok(backordersSrc.includes("sales-backorders-panel"));
  assert.ok(backordersSrc.includes("sales-backorders-table"));

  const drawerSrc = readFileSync(resolve(FRONTEND_ROOT, files[1]), "utf8");
  assert.ok(drawerSrc.includes("invoice-from-delivery-form"));
  assert.ok(drawerSrc.includes("formatMoneyRial"));
});
