import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  EMPTY_PARTY_FORM,
  buildCreateBody,
  buildUpdateBody,
  groupLabel,
  normalizeAmountText,
  normalizeDigits,
  roleLabel,
  validatePartyForm,
} from "./parties-ui.ts";

const valid = { ...EMPTY_PARTY_FORM, code: "C-100", name: "شرکت نمونه" };

test("normalizeDigits maps Persian and Arabic-Indic digits to ASCII", () => {
  assert.equal(normalizeDigits("۰۹۱۲۳۴۵۶۷۸۹"), "09123456789");
  assert.equal(normalizeDigits("٠١٢"), "012");
  assert.equal(normalizeDigits("abc1"), "abc1");
});

test("labels are Persian", () => {
  assert.equal(roleLabel("supplier"), "تأمین‌کننده");
  assert.equal(groupLabel("wholesale"), "عمده‌فروشی");
});

test("validatePartyForm requires code (create only) and name", () => {
  assert.equal(validatePartyForm(valid, "create"), null);
  assert.ok(validatePartyForm({ ...valid, code: "" }, "create"));
  assert.ok(validatePartyForm({ ...valid, code: "a b" }, "create"));
  assert.equal(validatePartyForm({ ...valid, code: "" }, "edit"), null);
  assert.ok(validatePartyForm({ ...valid, name: "  " }, "edit"));
});

test("validatePartyForm applies the backend patterns after digit normalisation", () => {
  assert.equal(validatePartyForm({ ...valid, nationalId: "۱۲۳۴۵۶۷۸۹۰۱" }, "create"), null);
  assert.ok(validatePartyForm({ ...valid, nationalId: "123" }, "create"));
  assert.ok(validatePartyForm({ ...valid, economicCode: "12345" }, "create"));
  assert.ok(validatePartyForm({ ...valid, phone: "12ab" }, "create"));
  assert.ok(validatePartyForm({ ...valid, email: "not-an-email" }, "create"));
  assert.equal(validatePartyForm({ ...valid, creditLimit: "100.50" }, "create"), null);
  assert.ok(validatePartyForm({ ...valid, creditLimit: "-5" }, "create"));
});

test("buildCreateBody drops empty optionals and normalises digits", () => {
  const body = buildCreateBody({ ...valid, phone: "۰۲۱۱۲۳۴۵۶۷۸", email: "  " });
  assert.equal(body.phone, "02112345678");
  assert.ok(!("email" in body));
  assert.ok(!("nationalId" in body));
  assert.equal(body.code, "C-100");
});

test("buildUpdateBody never sends the code", () => {
  const body = buildUpdateBody(valid);
  assert.ok(!("code" in body));
  assert.equal(body.name, "شرکت نمونه");
});

test("creditLimit stays a rial decimal string on the wire (backend converts to minor units)", () => {
  assert.equal(buildCreateBody({ ...valid, creditLimit: "100000000" }).creditLimit, "100000000");
  assert.equal(buildCreateBody({ ...valid, creditLimit: "100.5" }).creditLimit, "100.5");
  assert.equal(buildCreateBody({ ...valid, creditLimit: "۱٬۰۰۰٫۵۰" }).creditLimit, "1000.50");
  assert.equal(buildCreateBody({ ...valid, creditLimit: "1,000,000" }).creditLimit, "1000000");
  assert.ok(!("creditLimit" in buildCreateBody({ ...valid, creditLimit: "  " })));
  assert.equal(buildUpdateBody({ ...valid, creditLimit: "۲۵" }).creditLimit, "25");
  // Large values stay exact (no float round-trip).
  assert.equal(buildCreateBody({ ...valid, creditLimit: "9007199254740993.01" }).creditLimit, "9007199254740993.01");
});

test("normalizeAmountText and validation reject malformed amounts", () => {
  assert.equal(normalizeAmountText(" ۱۲٬۳۴۵٫۶ "), "12345.6");
  assert.ok(validatePartyForm({ ...valid, creditLimit: "1.234" }, "create"));
  assert.ok(validatePartyForm({ ...valid, creditLimit: "abc" }, "create"));
  assert.equal(validatePartyForm({ ...valid, creditLimit: "۱٬۰۰۰٫۵" }, "create"), null);
});
