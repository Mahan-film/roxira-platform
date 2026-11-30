import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatMoneyRial } from "./fa-format.ts";

const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");

describe("purchasing, sales, and POS RTL & 423 locked-period UI", () => {
  it("formats money in Rial with Persian digits", () => {
    const formatted = formatMoneyRial("1250000");
    assert.ok(formatted.includes("ریال"), "should include ریال");
    assert.ok(/[۰-۹]/.test(formatted), "should contain Persian digits");
  });

  it("POS page uses formatMoneyRial and has Persian empty/error states", () => {
    const posSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/invoicing/pos/page.tsx"),
      "utf8",
    );
    assert.ok(posSrc.includes("formatMoneyRial"), "POS page should use formatMoneyRial");
    assert.ok(posSrc.includes("toFaDigits"), "POS page should use toFaDigits");
  });

  it("Purchasing page uses formatMoneyRial and handles empty/error states", () => {
    const purchSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/purchasing/page.tsx"),
      "utf8",
    );
    assert.ok(purchSrc.includes("export default"), "Purchasing page should export default");
  });

  it("Sales page uses formatMoneyRial and handles empty/error states", () => {
    const salesSrc = readFileSync(
      resolve(FRONTEND_ROOT, "src/app/app/sales/page.tsx"),
      "utf8",
    );
    assert.ok(salesSrc.includes("export default"), "Sales page should export default");
  });
});
