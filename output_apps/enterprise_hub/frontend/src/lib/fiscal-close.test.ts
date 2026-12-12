import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  buildCloseChecklist,
  canConfirmClose,
  formatFiscalCloseError,
  mapServerCloseChecklist,
  normalizeName,
  periodLockState,
  toPersianDigits,
} from "./fiscal-close.ts";

const allOk = buildCloseChecklist({ draftCount: 0, bankDifferences: [] });

test("buildCloseChecklist with no drafts and no bank accounts is all ok/unknown", () => {
  assert.deepEqual(
    buildCloseChecklist({ draftCount: 0, bankDifferences: [] }).map((i) => i.status),
    ["ok", "ok", "unknown"],
  );
});

test("buildCloseChecklist with drafts blocks drafts and keeps bank ok", () => {
  const items = buildCloseChecklist({
    draftCount: 3,
    bankDifferences: [{ accountName: "بانک ملی", difference: 0 }],
  });
  assert.deepEqual(items.map((i) => i.status), ["blocked", "ok", "unknown"]);
  assert.ok(items[0].detail.includes("۳"));
});

test("buildCloseChecklist with unavailable data is all unknown", () => {
  assert.deepEqual(
    buildCloseChecklist({ draftCount: null, bankDifferences: null }).map((i) => i.status),
    ["unknown", "unknown", "unknown"],
  );
});

test("buildCloseChecklist blocks bank with a non-zero difference", () => {
  const items = buildCloseChecklist({
    draftCount: 0,
    bankDifferences: [{ accountName: "بانک ملت", difference: 125000 }],
  });
  assert.equal(items[1].status, "blocked");
  assert.ok(items[1].detail.includes("بانک ملت"));
});

test("buildCloseChecklist is unknown when a bank difference is null", () => {
  const items = buildCloseChecklist({
    draftCount: 0,
    bankDifferences: [{ accountName: "بانک ملت", difference: null }],
  });
  assert.equal(items[1].status, "unknown");
});

test("canConfirmClose accepts persian digits typed against latin year name", () => {
  assert.equal(canConfirmClose(allOk, "۱۴۰۵", "1405"), true);
});

test("canConfirmClose trims typed name", () => {
  assert.equal(canConfirmClose(allOk, " ۱۴۰۵ ", "۱۴۰۵"), true);
});

test("canConfirmClose rejects a mismatched year name", () => {
  assert.equal(canConfirmClose(allOk, "۱۴۰۴", "۱۴۰۵"), false);
});

test("canConfirmClose rejects when any item is blocked", () => {
  const items = buildCloseChecklist({ draftCount: 2, bankDifferences: [] });
  assert.equal(canConfirmClose(items, "۱۴۰۵", "۱۴۰۵"), false);
});

test("canConfirmClose rejects empty year name", () => {
  assert.equal(canConfirmClose(allOk, "", ""), false);
});

test("toPersianDigits maps digits and handles zero and negatives", () => {
  assert.equal(toPersianDigits(0), "۰");
  assert.equal(toPersianDigits(-1405), "-۱۴۰۵");
  assert.equal(toPersianDigits(12), "۱۲");
});

test("normalizeName strips ZWNJ and converts persian digits", () => {
  assert.equal(normalizeName("۱۴۰۵‌۰۱"), "140501");
});

test("periodLockState locks on an active overlapping lock", () => {
  assert.equal(
    periodLockState([{ periodStart: "2026-03-21", periodEnd: "2027-03-20", active: true }], "2026-03-21", "2027-03-20"),
    "locked",
  );
});

test("periodLockState ignores inactive locks and empty lock lists", () => {
  assert.equal(
    periodLockState([{ periodStart: "2026-03-21", periodEnd: "2027-03-20", active: false }], "2026-03-21", "2027-03-20"),
    "open",
  );
  assert.equal(periodLockState([], "2026-03-21", "2027-03-20"), "open");
});

test("periodLockState is open for a non-overlapping lock", () => {
  assert.equal(
    periodLockState([{ periodStart: "2025-01-01", periodEnd: "2025-12-29", active: true }], "2026-03-21", "2027-03-20"),
    "open",
  );
});

test("mapServerCloseChecklist maps blocking vs advisory items and preserves Persian counts", () => {
  const mapped = mapServerCloseChecklist([
    { code: "DRAFT_VOUCHERS", ok: false, count: 2, blocking: true, detail: "Draft vouchers" },
    { code: "UNBALANCED_ENTRIES", ok: true, count: 0, blocking: true, detail: "Unbalanced" },
    { code: "OPEN_INVOICES", ok: false, count: 4, blocking: false, detail: "Open invoices" },
  ]);
  assert.deepEqual(
    mapped.map((m) => ({ key: m.key, status: m.status })),
    [
      { key: "DRAFT_VOUCHERS", status: "blocked" },
      { key: "UNBALANCED_ENTRIES", status: "ok" },
      { key: "OPEN_INVOICES", status: "unknown" },
    ],
  );
  assert.ok(mapped[0].detail.includes("۲"));
  assert.ok(mapped[0].detail.includes("مسدودکننده"));
  assert.ok(mapped[2].detail.includes("۴"));
  assert.ok(mapped[2].detail.includes("هشدار"));
  assert.equal(canConfirmClose(mapped, "۱۴۰۵", "۱۴۰۵"), false);
});

test("mapServerCloseChecklist allows closing when only advisory items have non-zero counts", () => {
  const mapped = mapServerCloseChecklist([
    { code: "DRAFT_VOUCHERS", ok: true, count: 0, blocking: true, detail: "" },
    { code: "UNMATCHED_BANK_LINES", ok: false, count: 3, blocking: false, detail: "" },
  ]);
  assert.equal(canConfirmClose(mapped, "۱۴۰۵", "1405"), true);
});

test("formatFiscalCloseError maps HTTP 423 and 409 to Persian messages", () => {
  assert.match(formatFiscalCloseError(423), /دوره مالی قفل/);
  assert.match(formatFiscalCloseError(409), /تکراری|تداخل/);
  assert.equal(formatFiscalCloseError(423, "سال بسته است"), "سال بسته است");
  assert.match(formatFiscalCloseError(500), /ارتباط با سرور/);
});

test("fiscal-years page and checklist use logical CSS properties and expose S10 data-testid hooks", () => {
  const pageSrc = readFileSync(
    resolve(import.meta.dirname, "../app/app/accounting/fiscal-years/page.tsx"),
    "utf8",
  );
  const checklistSrc = readFileSync(
    resolve(import.meta.dirname, "../components/accounting/fiscal-close-checklist.tsx"),
    "utf8",
  );
  assert.equal(/\b(ml-|mr-|pl-|pr-|text-left|text-right)\b/.test(pageSrc), false);
  assert.equal(/\b(ml-|mr-|pl-|pr-|text-left|text-right)\b/.test(checklistSrc), false);
  for (const id of [
    "fiscal-years-page",
    "fiscal-year-create-form",
    "fiscal-year-create-btn",
    "fiscal-years-table",
    "fiscal-close-card",
    "fiscal-close-confirm-btn",
    "fiscal-reopen-card",
    "fiscal-reopen-confirm-btn",
  ]) {
    assert.ok(pageSrc.includes(id), `missing data-testid ${id}`);
  }
});
