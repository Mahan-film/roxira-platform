import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  SALES_GROUP_BY_LABELS,
  formatForeignNets,
  parseRialMinor,
  sumRialAmounts,
} from "./sales-report-ui.ts";

const FRONTEND_ROOT = path.resolve(import.meta.dirname, "../..");

test("sumRialAmounts uses exact bigint minor units beyond Number.MAX_SAFE_INTEGER", () => {
  assert.equal(sumRialAmounts(["9007199254740991.50", "0.50", "-100.00"]), "9007199254740892");
  assert.equal(sumRialAmounts([1000, "250.25", "-50.10"]), "1200.15");
  assert.equal(sumRialAmounts([]), "0");
});

test("parseRialMinor rejects malformed strings", () => {
  assert.throws(() => parseRialMinor("not-a-number"));
});

test("formatForeignNets handles empty and populated arrays", () => {
  assert.equal(formatForeignNets([]), "—");
  assert.equal(formatForeignNets([{ currency: "USD", net: "125.50" }]), "125.50 USD");
});

test("sales report page uses formatMoneyRial, getSalesReport, downloadSalesReport, and logical CSS", () => {
  const pagePath = path.join(FRONTEND_ROOT, "src/app/app/reports/sales/page.tsx");
  const source = fs.readFileSync(pagePath, "utf8");

  assert.match(source, /formatMoneyRial/);
  assert.match(source, /getSalesReport/);
  assert.match(source, /downloadSalesReport/);
  assert.doesNotMatch(source, /\b(?:ml|mr|pl|pr)-\d|\btext-(?:left|right)\b/);
});

test("sales report route is wired in nav-menu.ts and reports-hub.ts", () => {
  const navSource = fs.readFileSync(path.join(FRONTEND_ROOT, "src/lib/nav-menu.ts"), "utf8");
  const hubSource = fs.readFileSync(path.join(FRONTEND_ROOT, "src/lib/reports-hub.ts"), "utf8");

  assert.match(navSource, /href:\s*"\/app\/reports\/sales"/);
  assert.match(hubSource, /key:\s*"sales"/);
  assert.equal(Object.keys(SALES_GROUP_BY_LABELS).length, 3);
});
