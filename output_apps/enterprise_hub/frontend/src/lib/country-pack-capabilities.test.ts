import test from "node:test";
import assert from "node:assert/strict";

import {
  formatPackCapabilitySummary,
  formatPackMoney,
  resolveCountryPackCapabilities,
} from "./country-pack-capabilities.ts";

test("resolveCountryPackCapabilities defaults safely to the default pack", () => {
  const caps = resolveCountryPackCapabilities(null);
  assert.equal(caps.countryCode, "IR");
  assert.equal(caps.bookCurrencyCode, "IRR");
  assert.equal(caps.direction, "rtl");
  assert.equal(caps.supportsJalali, true);
  assert.equal(caps.hasEInvoice, true);
  assert.equal(caps.hasChequeRail, true);
  assert.ok(formatPackMoney("150000", caps).includes("ریال"));
  assert.ok(formatPackCapabilitySummary(caps).includes("صورتحساب الکترونیکی فعال"));
});

test("resolveCountryPackCapabilities gates e-invoice and direction for non-default packs", () => {
  const ltrNoEInvoice = resolveCountryPackCapabilities({
    countryCode: "DE",
    bookCurrencyCode: "EUR",
    locale: "de-DE",
    defaultCalendar: "gregorian",
  });
  assert.equal(ltrNoEInvoice.direction, "ltr");
  assert.equal(ltrNoEInvoice.supportsJalali, false);
  assert.equal(ltrNoEInvoice.hasEInvoice, false);
  assert.equal(ltrNoEInvoice.hasChequeRail, false);
  assert.equal(formatPackMoney(250, ltrNoEInvoice), "250 EUR");

  const ltrWithEInvoice = resolveCountryPackCapabilities({
    countryCode: "MY",
    bookCurrencyCode: "MYR",
    locale: "ms-MY",
    defaultCalendar: "gregorian",
  });
  assert.equal(ltrWithEInvoice.direction, "ltr");
  assert.equal(ltrWithEInvoice.hasEInvoice, true);
  assert.equal(ltrWithEInvoice.hasChequeRail, false);
});
