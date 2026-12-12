import assert from "node:assert/strict";
import test from "node:test";

import {
  FINANCE_UI,
  directionOf,
  formatDecimalString,
  formatFinanceCell,
  pickRecorderMimeType,
  voiceFileName,
} from "./finance-assistant-ui.ts";

test("every language has the same text keys and six suggestions", () => {
  const keys = Object.keys(FINANCE_UI.fa).sort();
  for (const language of ["fa", "de", "en"] as const) {
    assert.deepEqual(Object.keys(FINANCE_UI[language]).sort(), keys);
    assert.equal(FINANCE_UI[language].suggestions.length, 6);
  }
});

test("direction follows the language", () => {
  assert.equal(directionOf("fa"), "rtl");
  assert.equal(directionOf("de"), "ltr");
  assert.equal(directionOf("en"), "ltr");
});

test("money strings use the locale and currency of the company", () => {
  assert.equal(formatFinanceCell("1234.50", "money", "EUR", "de-DE"), "1.234,50\u00a0€");
  assert.equal(formatFinanceCell("1234.5", "money", "EUR", "en-US"), "€1,234.50");
  assert.equal(formatFinanceCell("1000.00", "money", "IRR", "fa-IR"), "۱٬۰۰۰\u00a0ریال");
  assert.equal(formatFinanceCell("1000.00", "money", "IRT", "fa-IR"), "۱٬۰۰۰\u00a0تومان");
});

test("int and rate numbers are formatted with Intl", () => {
  assert.equal(formatFinanceCell(3, "int", "EUR", "en-US"), "3");
  assert.equal(formatFinanceCell(1234, "int", "EUR", "de-DE"), "1.234");
  assert.equal(formatFinanceCell(0.92, "rate", "EUR", "en-US"), "0.92");
});

test("decimal strings beyond 2^53 stay exact in fa, de and en", () => {
  const big = "9007199254740993.01";
  assert.equal(formatDecimalString(big, "en-US", 2), "9,007,199,254,740,993.01");
  assert.equal(formatDecimalString(big, "de-DE", 2), "9.007.199.254.740.993,01");
  assert.equal(formatDecimalString(big, "fa-IR", 2), "۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳٫۰۱");
  assert.equal(formatFinanceCell("123456789012345678901234.99", "money", "EUR", "de-DE"), "123.456.789.012.345.678.901.234,99\u00a0€");
});

test("negative amounts keep the sign and negative zero loses it", () => {
  assert.equal(formatFinanceCell("-1234.50", "money", "EUR", "en-US"), "-€1,234.50");
  assert.equal(formatFinanceCell("-1234.50", "money", "EUR", "de-DE"), "-1.234,50\u00a0€");
  assert.equal(formatDecimalString("-1234.5", "en-US"), "-1,234.5");
  assert.equal(formatDecimalString("-0.00", "en-US", 2), "0.00");
  assert.equal(formatDecimalString("-9007199254740993", "en-US"), "-9,007,199,254,740,993");
  assert.match(formatDecimalString("-1234", "fa-IR") ?? "", /^\u200e?[−-]\u200e?۱٬۲۳۴$|^[−-]۱٬۲۳۴$/);
});

test("small, padded and malformed strings", () => {
  assert.equal(formatDecimalString("0.5", "en-US", 2), "0.50");
  assert.equal(formatDecimalString("007", "en-US"), "7");
  assert.equal(formatDecimalString("999", "en-US"), "999");
  assert.equal(formatDecimalString("1e5", "en-US"), null);
  assert.equal(formatFinanceCell("n/a", "money", "EUR", "en-US"), "n/a");
});

test("null, text, and invalid numeric money cells", () => {
  assert.equal(formatFinanceCell(null, "money", "EUR", "de-DE"), "—");
  assert.equal(formatFinanceCell("Alpha GmbH", "text", "EUR", "de-DE"), "Alpha GmbH");
  assert.throws(
    () => formatFinanceCell(1234.5 as never, "money", "EUR", "en-US"),
    TypeError,
  );
});

test("recorder mime picks the first supported container, or null", () => {
  assert.equal(pickRecorderMimeType((m) => m === "audio/mp4"), "audio/mp4");
  assert.equal(pickRecorderMimeType(() => true), "audio/webm;codecs=opus");
  assert.equal(pickRecorderMimeType(() => false), null);
  assert.equal(voiceFileName("audio/mp4"), "question.m4a");
  assert.equal(voiceFileName("audio/webm;codecs=opus"), "question.webm");
  assert.equal(voiceFileName("audio/ogg;codecs=opus"), "question.ogg");
});
