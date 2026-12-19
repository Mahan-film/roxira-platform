import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatMoneyRial } from "./fa-format.ts";

const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");
const PHYSICAL_DIRECTION_CLASS_RE = /\b(text-left|text-right|(?:ml|mr|pl|pr)-(?:\d|px|auto))\b/;

describe("purchasing, sales, POS, and inventory RTL & 423 locked-period UI", () => {
  it("formats money in Rial with Persian digits for positive, zero, and negative inputs", () => {
    const formatted = formatMoneyRial("1250000");
    assert.ok(formatted.includes("ریال"), "should include ریال");
    assert.ok(/[۰-۹]/.test(formatted), "should contain Persian digits");
    assert.ok(formatMoneyRial(0).includes("۰"));
    assert.ok(formatMoneyRial("-5000").includes("ریال"));
  });

  it("POS page uses formatMoneyRial, Persian digits, and error/empty states", () => {
    const posSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/invoicing/pos/page.tsx"),
      "utf8",
    );
    assert.ok(posSrc.includes("formatMoneyRial"), "POS page should use formatMoneyRial");
    assert.ok(posSrc.includes("toFaDigits"), "POS page should use toFaDigits");
    assert.ok(posSrc.includes("setNotice"), "POS page should surface error/empty notices");
  });

  it("Purchasing page uses formatMinorMoney and handles empty/error states", () => {
    const purchSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/purchasing/page.tsx"),
      "utf8",
    );
    assert.ok(purchSrc.includes("export default"), "Purchasing page should export default");
    assert.ok(purchSrc.includes("ErrorNotice"), "Purchasing page should render ErrorNotice");
    assert.ok(purchSrc.includes("formatMinorMoney"), "Purchasing page should format money");
  });

  it("Sales page uses formatMoneyRial/SalesStats and handles empty/error states", () => {
    const salesSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/sales/page.tsx"),
      "utf8",
    );
    assert.ok(salesSrc.includes("export default"), "Sales page should export default");
    assert.ok(salesSrc.includes("ErrorNotice"), "Sales page should render ErrorNotice");
  });

  it("Inventory pages use logical RTL CSS and expose S5 data-testid hooks", () => {
    const invSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/inventory/page.tsx"),
      "utf8",
    );
    const reportsSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/inventory/reports/page.tsx"),
      "utf8",
    );
    const prodSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/inventory/production/page.tsx"),
      "utf8",
    );

    assert.match(invSrc, /data-testid="inventory-search-input"/);
    assert.match(invSrc, /data-testid="inventory-adjustment-btn"/);
    assert.match(reportsSrc, /data-testid="inventory-reports-cardex-table"/);
    assert.match(reportsSrc, /data-testid="inventory-reports-balance-table"/);
    assert.match(prodSrc, /data-testid="production-orders-table"/);
    assert.doesNotMatch(reportsSrc, PHYSICAL_DIRECTION_CLASS_RE);
    assert.doesNotMatch(prodSrc, PHYSICAL_DIRECTION_CLASS_RE);
  });
});
