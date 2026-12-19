import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const FRONTEND_ROOT = path.resolve(import.meta.dirname, "../..");

test("accounting reports page renders on-screen AgeingView and calls getAgeingReport", () => {
  const pagePath = path.join(FRONTEND_ROOT, "src/app/app/accounting/reports/page.tsx");
  const viewsPath = path.join(FRONTEND_ROOT, "src/components/accounting/reports/report-views.tsx");
  const clientPath = path.join(FRONTEND_ROOT, "src/lib/api/accounting-reports-client.ts");

  const pageSource = fs.readFileSync(pagePath, "utf8");
  const viewsSource = fs.readFileSync(viewsPath, "utf8");
  const clientSource = fs.readFileSync(clientPath, "utf8");

  assert.match(pageSource, /getAgeingReport/);
  assert.match(pageSource, /<AgeingView report=\{loaded\.data\}/);
  assert.doesNotMatch(pageSource, /type ExportOnlyTab\s*=\s*"ageing"/);

  assert.match(viewsSource, /export function AgeingView/);
  assert.match(viewsSource, /data-testid="ageing-report-table"/);
  assert.match(viewsSource, /formatReportMoney/);

  assert.match(clientSource, /export const getAgeingReport/);
  assert.match(clientSource, /report<AccountingAgeingReport>\("ageing"/);
});
