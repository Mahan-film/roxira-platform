import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { applyScannedStockItem, formatPosSubmitError } from "./pos-ui-parity.ts";

test("applyScannedStockItem fills empty line, increments existing SKU, and appends new item", () => {
  let seq = 10;
  const nextUid = () => ++seq;

  const first = applyScannedStockItem(
    [{ uid: 1, code: "", description: "", quantity: "1", unitPrice: "" }],
    { sku: "SKU-1", barcode: "6260001", name: "کالای اول" },
    nextUid,
  );
  assert.equal(first.length, 1);
  assert.equal(first[0]?.code, "SKU-1");
  assert.equal(first[0]?.quantity, "1");

  const second = applyScannedStockItem(
    first,
    { sku: "SKU-1", barcode: "6260001", name: "کالای اول" },
    nextUid,
  );
  assert.equal(second.length, 1);
  assert.equal(second[0]?.quantity, "2");

  const third = applyScannedStockItem(
    second,
    { sku: "SKU-2", barcode: "6260002", name: "کالای دوم" },
    nextUid,
  );
  assert.equal(third.length, 2);
  assert.equal(third[1]?.uid, 11);
  assert.equal(third[1]?.code, "SKU-2");
});

test("formatPosSubmitError returns Persian locked-period message on HTTP 423", () => {
  assert.match(formatPosSubmitError({ statusCode: 423 }), /قفل|۴۲۳/);
  assert.match(formatPosSubmitError({ statusCode: 409 }), /۴۰۹|تداخل/);
});

test("POS UI exposes S5 data-testid hooks and uses logical CSS in pos-return-panel", () => {
  const posSrc = readFileSync(
    join(process.cwd(), "src/app/app/invoicing/pos/page.tsx"),
    "utf8",
  );
  const retSrc = readFileSync(
    join(process.cwd(), "src/components/invoicing/pos-return-panel.tsx"),
    "utf8",
  );
  const dayEndSrc = readFileSync(
    join(process.cwd(), "src/app/app/invoicing/pos/day-end/page.tsx"),
    "utf8",
  );
  assert.match(posSrc, /BarcodeScanBox/);
  assert.match(posSrc, /data-testid="pos-submit-btn"/);
  assert.match(dayEndSrc, /data-testid="pos-day-end-page"/);
  assert.doesNotMatch(retSrc, /\b(text-left|text-right|ml-|mr-|pl-|pr-)\b/);
});
