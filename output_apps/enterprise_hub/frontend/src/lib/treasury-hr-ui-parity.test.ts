import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const FRONTEND_SRC = path.resolve(import.meta.dirname, "..");

const TREASURY_HR_UI_FILES = [
  "app/app/money/page.tsx",
  "components/hr/employee-table.tsx",
  "components/treasury/cash-boxes-view.tsx",
  "components/treasury/petty-cash-view.tsx",
  "components/treasury/receipt-payment-voucher-drawer.tsx",
  "components/cheques/cheque-calculator.tsx",
];

const PHYSICAL_DIR_RE = /\b(text-left|text-right|ml-\d|mr-\d|pl-\d|pr-\d|left-\d|right-\d)\b/;

test("S6/S9 treasury and HR UI files avoid physical directional classes", () => {
  for (const rel of TREASURY_HR_UI_FILES) {
    const content = fs.readFileSync(path.join(FRONTEND_SRC, rel), "utf8");
    const match = content.match(PHYSICAL_DIR_RE);
    assert.equal(
      match,
      null,
      `Found physical directional class '${match?.[0]}' in ${rel}`,
    );
  }
});

test("S6/S9 treasury and HR UI files include stable data-testid hooks", () => {
  const money = fs.readFileSync(path.join(FRONTEND_SRC, "app/app/money/page.tsx"), "utf8");
  assert.match(money, /data-testid="money-import-statement-btn"/);
  assert.match(money, /data-testid="money-reconcile-wizard-btn"/);

  const cashBoxes = fs.readFileSync(
    path.join(FRONTEND_SRC, "components/treasury/cash-boxes-view.tsx"),
    "utf8",
  );
  assert.match(cashBoxes, /data-testid="cash-box-create-btn"/);
  assert.match(cashBoxes, /data-testid="cash-box-transfer-btn"/);

  const petty = fs.readFileSync(
    path.join(FRONTEND_SRC, "components/treasury/petty-cash-view.tsx"),
    "utf8",
  );
  assert.match(petty, /data-testid="petty-cash-create-btn"/);
});
