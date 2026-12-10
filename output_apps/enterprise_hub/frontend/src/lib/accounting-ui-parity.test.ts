import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const FRONTEND_SRC = path.resolve(import.meta.dirname, "..");

const ACCOUNTING_UI_FILES = [
  "components/accounting/voucher-detail-modal.tsx",
  "components/accounting/account-review.tsx",
  "app/app/accounting/fiscal-years/page.tsx",
  "app/app/accounting/fixed-assets/page.tsx",
  "app/app/accounting/recurring-vouchers/page.tsx",
];

const PHYSICAL_DIR_RE = /\b(text-left|text-right|ml-\d|mr-\d|pl-\d|pr-\d|left-\d|right-\d)\b/;

test("S7/S8/S10 accounting UI files avoid physical directional classes", () => {
  for (const rel of ACCOUNTING_UI_FILES) {
    const content = fs.readFileSync(path.join(FRONTEND_SRC, rel), "utf8");
    const match = content.match(PHYSICAL_DIR_RE);
    assert.equal(
      match,
      null,
      `Found physical directional class '${match?.[0]}' in ${rel}`,
    );
  }
});

test("S7/S8/S10 accounting UI files include stable data-testid hooks", () => {
  const vouchers = fs.readFileSync(
    path.join(FRONTEND_SRC, "app/app/accounting/vouchers/page.tsx"),
    "utf8",
  );
  assert.match(vouchers, /data-testid="vouchers-page"/);
  assert.match(vouchers, /data-testid="new-voucher-btn"/);
  assert.match(vouchers, /data-testid="voucher-review-toggle"/);

  const review = fs.readFileSync(
    path.join(FRONTEND_SRC, "components/accounting/account-review.tsx"),
    "utf8",
  );
  assert.match(review, /data-testid="account-review-search"/);
});
