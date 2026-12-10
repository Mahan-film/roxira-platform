import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const TAX_UI_FILES = [
  "src/app/app/tax/page.tsx",
  "src/app/app/tax/electronic-books/page.tsx",
];

const PHYSICAL_DIR_RE = /\b(?:ml|mr|pl|pr)-\d+|\btext-(?:left|right)\b/;

test("S12 tax pages use logical CSS classes only", () => {
  for (const relPath of TAX_UI_FILES) {
    const src = readFileSync(resolve(process.cwd(), relPath), "utf8");
    const match = src.match(PHYSICAL_DIR_RE);
    assert.equal(
      match,
      null,
      `Found physical directional class "${match?.[0]}" in ${relPath}`,
    );
  }
});

test("S12 tax and electronic books pages expose data-testid hooks", () => {
  const taxPage = readFileSync(
    resolve(process.cwd(), "src/app/app/tax/page.tsx"),
    "utf8",
  );
  const ebPage = readFileSync(
    resolve(process.cwd(), "src/app/app/tax/electronic-books/page.tsx"),
    "utf8",
  );
  assert.match(taxPage, /data-testid="tax-page"/);
  assert.match(taxPage, /data-testid="tax-tab-vat"/);
  assert.match(taxPage, /data-testid="tax-tab-moadian"/);
  assert.match(taxPage, /data-testid="tax-seasonal-card"/);
  assert.match(taxPage, /data-testid="tax-vat-return-alert"/);
  assert.match(taxPage, /data-testid="tax-vat-sales-table"/);
  assert.match(taxPage, /data-testid="tax-moadian-card"/);
  assert.match(taxPage, /data-testid="tax-moadian-submit-btn"/);
  assert.match(ebPage, /data-testid="electronic-books-page"/);
  assert.match(ebPage, /data-testid="electronic-books-download-xlsx-btn"/);
  assert.match(ebPage, /data-testid="electronic-books-download-csv-btn"/);
});
