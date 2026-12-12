import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatMinorMoney,
  formatPurchasingError,
  formatQuantity,
  formatWeight,
} from "../components/purchasing/purchasing-format.ts";

const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");

test("formatMinorMoney formats bigint minor units string into Rial string", () => {
  // 5000000 minor units = 50,000 rials
  const formatted = formatMinorMoney("5000000");
  assert.match(formatted, /۵۰٬۰۰۰\s*ریال/);

  // 0 minor units
  assert.match(formatMinorMoney("0"), /۰\s*ریال/);

  // null or empty
  assert.equal(formatMinorMoney(null), "—");
  assert.equal(formatMinorMoney(""), "—");
});

test("formatQuantity converts hundredths to standard quantity representation", () => {
  // "1000" hundredths = 10
  assert.match(formatQuantity("1000"), /۱۰/);

  // "450" hundredths = 4.5
  assert.match(formatQuantity("450"), /۴٫۵/);

  // null or empty
  assert.equal(formatQuantity(null), "—");
  assert.equal(formatQuantity(""), "—");
});

test("formatWeight converts thousandths of kg to kilograms", () => {
  // "1500" = 1.5 kg
  assert.match(formatWeight("1500"), /۱٫۵\s*کیلوگرم/);

  // null or empty
  assert.equal(formatWeight(null), "—");
  assert.equal(formatWeight(""), "—");
});

test("formatPurchasingError maps HTTP 423 and 409 to Persian messages", () => {
  assert.match(formatPurchasingError(423), /دوره مالی قفل/);
  assert.match(formatPurchasingError(409), /تداخل/);
  assert.equal(formatPurchasingError(423, "سال بسته است"), "سال بسته است");
  assert.match(formatPurchasingError(500), /ارتباط با سرور/);
});

test("purchasing UI uses logical CSS properties and exposes S4 data-testid hooks", () => {
  const files = [
    "src/app/app/purchasing/page.tsx",
    "src/components/purchasing/order-detail-drawer.tsx",
    "src/components/purchasing/receipt-detail-drawer.tsx",
    "src/components/purchasing/receipt-create-drawer.tsx",
    "src/components/purchasing/invoice-create-drawer.tsx",
    "src/components/purchasing/invoice-detail-drawer.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(resolve(FRONTEND_ROOT, rel), "utf8");
    assert.equal(
      /\b(ml-|mr-|pl-|pr-|text-left|text-right|right-3|left-3)\b/.test(src),
      false,
      `${rel} contains physical CSS class`,
    );
  }
  const pageSrc = readFileSync(resolve(FRONTEND_ROOT, files[0]), "utf8");
  for (const id of [
    "purchasing-cycle-page",
    "purchasing-orders-table",
    "purchasing-receipts-table",
    "purchasing-invoices-table",
  ]) {
    assert.ok(pageSrc.includes(id), `missing data-testid ${id}`);
  }
});
