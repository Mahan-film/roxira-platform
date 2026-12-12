import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildConvertRequestPayload,
  formatPurchaseRequestError,
  parsePurchaseRequestLinesInput,
  PURCHASE_REQUEST_STATUS_META,
} from "./purchase-requests-ui.ts";

test("parsePurchaseRequestLinesInput scales decimal quantities into hundredths", () => {
  const res = parsePurchaseRequestLinesInput([
    { sku: "SKU-100", quantity: "۱۲.۵" },
    { sku: "", quantity: "" },
  ]);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.lines, [{ sku: "SKU-100", quantity: "1250" }]);

  const bad = parsePurchaseRequestLinesInput([{ sku: "SKU-100", quantity: "0" }]);
  assert.ok(bad.error);
  assert.equal(bad.lines.length, 0);
});

test("buildConvertRequestPayload converts Rial prices into bigint minor units", () => {
  const res = buildConvertRequestPayload({
    supplierCode: "SUP-01",
    warehouseIdRaw: "3",
    orderDate: "2026-12-10",
    lines: [{ sku: "SKU-100", quantity: "500" }],
    unitPriceRials: { "SKU-100": "250000" },
  });
  assert.equal(res.error, undefined);
  assert.deepEqual(res.payload, {
    supplierCode: "SUP-01",
    warehouseId: 3,
    orderDate: "2026-12-10",
    prices: { "SKU-100": "25000000" },
  });
});

test("formatPurchaseRequestError maps 423 locked period and 409 conflict", () => {
  assert.match(formatPurchaseRequestError({ statusCode: 423 }), /قفل|۴۲۳/);
  assert.match(formatPurchaseRequestError({ statusCode: 409 }), /۴۰۹|وضعیت/);
  assert.equal(PURCHASE_REQUEST_STATUS_META.OPEN.label, "باز");
});

test("purchase-requests-panel uses logical CSS and exposes S4 data-testid hooks", () => {
  const src = readFileSync(
    join(process.cwd(), "src/components/purchasing/purchase-requests-panel.tsx"),
    "utf8",
  );
  assert.match(src, /data-testid="purchase-requests-panel"/);
  assert.match(src, /data-testid="purchase-requests-table"/);
  assert.doesNotMatch(src, /\b(text-left|text-right|(?:ml|mr|pl|pr)-(?:\d|px|auto))\b/);
});
