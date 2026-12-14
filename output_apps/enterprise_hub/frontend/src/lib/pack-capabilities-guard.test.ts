import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPackUiBadge, resolvePackUiCapabilities } from "./pack-capabilities-guard.ts";

describe("resolvePackUiCapabilities", () => {
  it("defaults to the default pack RTL/Jalali/e-invoice capabilities when metadata is missing", () => {
    const caps = resolvePackUiCapabilities(null);
    assert.equal(caps.countryCode, "IR");
    assert.equal(caps.bookCurrencyCode, "IRR");
    assert.equal(caps.defaultCalendar, "JALALI");
    assert.equal(caps.direction, "rtl");
    assert.equal(caps.supportsJalali, true);
    assert.equal(caps.supportsEInvoice, true);
    assert.match(formatPackUiBadge(caps), /IR/);
  });

  it("switches to LTR/Gregorian when tenant locale and calendar are non-RTL", () => {
    const caps = resolvePackUiCapabilities({
      id: "t-2",
      name: "Non-default Tenant",
      slug: "non-default",
      tenantRole: null,
      countryCode: "DE",
      bookCurrencyCode: "EUR",
      defaultCalendar: "GREGORIAN",
      locale: "en-US",
    });
    assert.equal(caps.countryCode, "DE");
    assert.equal(caps.bookCurrencyCode, "EUR");
    assert.equal(caps.defaultCalendar, "GREGORIAN");
    assert.equal(caps.direction, "ltr");
    assert.equal(caps.supportsJalali, false);
    assert.equal(caps.supportsEInvoice, false);
  });
});
