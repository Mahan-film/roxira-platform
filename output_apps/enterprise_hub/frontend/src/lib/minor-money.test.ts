import { strict as assert } from "node:assert";
import { test } from "node:test";

import { minorToRialString, rialToMinorString } from "./minor-money.ts";

test("minorToRialString shifts two decimals exactly, even past Number precision", () => {
  assert.equal(minorToRialString("12345"), "123.45");
  assert.equal(minorToRialString("12300"), "123");
  assert.equal(minorToRialString("5"), "0.05");
  assert.equal(minorToRialString("-500"), "-5");
  assert.equal(minorToRialString("123456789012345678901"), "1234567890123456789.01");
  assert.equal(minorToRialString("0"), "0");
  assert.equal(minorToRialString("abc"), "");
});

test("rialToMinorString accepts up to two decimals and any digit script", () => {
  assert.equal(rialToMinorString("123.45"), "12345");
  assert.equal(rialToMinorString("۱۲۳٫۴"), "12340");
  assert.equal(rialToMinorString("1,000"), "100000");
  assert.equal(rialToMinorString("0"), "0");
  assert.equal(rialToMinorString("1.234"), null);
  assert.equal(rialToMinorString("-1"), null);
  assert.equal(rialToMinorString(""), null);
});

test("the two helpers round-trip", () => {
  for (const minor of ["0", "1", "99", "100", "123456"]) {
    assert.equal(rialToMinorString(minorToRialString(minor)), minor);
  }
});
