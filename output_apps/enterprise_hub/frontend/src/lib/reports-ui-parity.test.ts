import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const REPORT_UI_FILES = [
  "src/components/accounting/reports/report-views.tsx",
  "src/components/accounting/reports/report-controls.tsx",
  "src/app/app/accounting/reports/page.tsx",
  "src/app/app/accounting/reports/cost-centres/page.tsx",
  "src/app/app/accounting/reports/consolidated/page.tsx",
  "src/app/app/accounting/budget-vs-actual/page.tsx",
  "src/app/app/accounting/report-builder/page.tsx",
  "src/app/app/reports/gross-profit/page.tsx",
];

const PHYSICAL_DIR_RE = /\b(?:ml|mr|pl|pr)-\d+|\btext-(?:left|right)\b/;

test("S11 report pages and components use logical CSS classes only", () => {
  for (const relPath of REPORT_UI_FILES) {
    const src = readFileSync(resolve(process.cwd(), relPath), "utf8");
    const match = src.match(PHYSICAL_DIR_RE);
    assert.equal(
      match,
      null,
      `Found physical directional class "${match?.[0]}" in ${relPath}`,
    );
  }
});

test("S11 report views and tabs expose data-testid hooks", () => {
  const reportsPage = readFileSync(
    resolve(process.cwd(), "src/app/app/accounting/reports/page.tsx"),
    "utf8",
  );
  const reportViews = readFileSync(
    resolve(process.cwd(), "src/components/accounting/reports/report-views.tsx"),
    "utf8",
  );
  assert.match(reportsPage, /data-testid="reports-tablist"/);
  assert.match(reportsPage, /data-testid=\{`report-tab-\$\{item\.key\}`\}/);
  assert.match(reportsPage, /data-testid="report-card"/);
  assert.match(reportViews, /data-testid="report-view-balance-sheet"/);
  assert.match(reportViews, /data-testid="report-view-income-statement"/);
  assert.match(reportViews, /data-testid="report-view-cash-flow"/);
  assert.match(reportViews, /data-testid="report-view-equity-changes"/);
  assert.match(reportViews, /data-testid="report-view-trial-balance"/);
  assert.match(reportViews, /data-testid="report-view-ledger"/);
});
