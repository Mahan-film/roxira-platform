import assert from "node:assert/strict";
import test from "node:test";

import { formatMoneyRial } from "./fa-format.ts";
import {
  FINANCE_UI,
  directionOf,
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

test("money, int and rate cells use the locale and currency of the company", () => {
  assert.match(formatFinanceCell(1234.5, "money", "EUR", "de-DE"), /1\.234,50/);
  assert.match(formatFinanceCell(1234.5, "money", "EUR", "de-DE"), /€/);
  assert.match(formatFinanceCell(1234.5, "money", "EUR", "en-US"), /€1,234\.50/);
  assert.equal(formatFinanceCell(3, "int", "EUR", "en-US"), "3");
  assert.equal(formatFinanceCell(0.92, "rate", "EUR", "en-US"), "0.92");
  assert.equal(formatFinanceCell(1000, "money", "IRR", "fa-IR"), formatMoneyRial(1000));
});

test("null and exact-string cells are never rounded", () => {
  assert.equal(formatFinanceCell(null, "money", "EUR", "de-DE"), "—");
  assert.equal(formatFinanceCell("9007199254740993.01", "money", "EUR", "de-DE"), "9007199254740993.01");
  assert.equal(formatFinanceCell("Alpha GmbH", "text", "EUR", "de-DE"), "Alpha GmbH");
});

test("recorder mime picks the first supported container, or null", () => {
  assert.equal(pickRecorderMimeType((m) => m === "audio/mp4"), "audio/mp4");
  assert.equal(pickRecorderMimeType(() => true), "audio/webm;codecs=opus");
  assert.equal(pickRecorderMimeType(() => false), null);
  assert.equal(voiceFileName("audio/mp4"), "question.m4a");
  assert.equal(voiceFileName("audio/webm;codecs=opus"), "question.webm");
  assert.equal(voiceFileName("audio/ogg;codecs=opus"), "question.ogg");
});
