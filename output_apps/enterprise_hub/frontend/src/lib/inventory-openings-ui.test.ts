import { strict as assert } from "node:assert";
import { test } from "node:test";

import { buildDraftBody, openingStep, parseOpeningLines, postBody, problemLabel, validateDraftForm } from "./inventory-openings-ui.ts";

test("parseOpeningLines reads comma, semicolon and tab rows and skips a header", () => {
  const { lines, errors } = parseOpeningLines("sku,quantity,unitCost\nA-1,10,2500.5\nB-2;۵;۱۰۰\nC-3\t2.25\t0");
  assert.deepEqual(errors, []);
  assert.deepEqual(lines, [
    { sku: "A-1", quantity: 10, unitCost: 2500.5 },
    { sku: "B-2", quantity: 5, unitCost: 100 },
    { sku: "C-3", quantity: 2.25, unitCost: 0 },
  ]);
});

test("parseOpeningLines reports each bad row with its line number and keeps the good ones", () => {
  const { lines, errors } = parseOpeningLines("A-1,10,5\nB-2,abc,5\nC-3,1.234,5\nD-4,2,-1\n,3,3");
  assert.equal(lines.length, 1);
  assert.equal(errors.length, 4);
  assert.match(errors[0], /سطر 2/);
});

test("an empty cost means zero and a blank text gives no lines", () => {
  assert.deepEqual(parseOpeningLines("A-1,4").lines, [{ sku: "A-1", quantity: 4, unitCost: 0 }]);
  assert.deepEqual(parseOpeningLines("  \n\n"), { lines: [], errors: [] });
});

test("draft form validation and body", () => {
  assert.ok(validateDraftForm({ toWarehouseId: "", docDate: "2026-03-20", note: "" }));
  assert.ok(validateDraftForm({ toWarehouseId: "1", docDate: "", note: "" }));
  assert.equal(validateDraftForm({ toWarehouseId: "1", docDate: "2026-03-20", note: "" }), null);
  assert.deepEqual(buildDraftBody({ toWarehouseId: "3", docDate: "2026-03-20", note: " " }), { toWarehouseId: 3, docDate: "2026-03-20" });
});

test("openingStep follows the review state", () => {
  assert.equal(openingStep({ status: "POSTED", lineCount: 2, reviewed: true, canPost: false }), "done");
  assert.equal(openingStep({ status: "DRAFT", lineCount: 0, reviewed: false, canPost: false }), "lines");
  assert.equal(openingStep({ status: "DRAFT", lineCount: 2, reviewed: false, canPost: false }), "review");
  assert.equal(openingStep({ status: "DRAFT", lineCount: 2, reviewed: true, canPost: true }), "post");
});

test("postBody repeats the numbers the user reviewed; problem labels are Persian", () => {
  assert.deepEqual(postBody({ lineCount: 3, totalValue: 1250.5 }), { lineCount: 3, totalValue: 1250.5 });
  assert.equal(problemLabel("UNKNOWN_SKU"), "کد کالا در فهرست نیست");
});
