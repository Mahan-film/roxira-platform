import assert from "node:assert/strict";
import test from "node:test";

import { resolveCycleUiState, toPersianDigits } from "./cycle-ui-states.ts";

test("resolveCycleUiState returns locked_period for HTTP 423", () => {
  const res = resolveCycleUiState({
    loading: false,
    itemCount: 3,
    errorMessage: "Period locked",
    errorStatusCode: 423,
  });
  assert.equal(res.kind, "locked_period");
  assert.match(res.message ?? "", /دوره مالی قفل/);
});

test("resolveCycleUiState returns empty when loaded with zero items", () => {
  const res = resolveCycleUiState({
    loading: false,
    itemCount: 0,
    errorMessage: null,
  });
  assert.equal(res.kind, "empty");
  assert.ok(res.message);
});

test("resolveCycleUiState returns error when errorMessage is present", () => {
  const res = resolveCycleUiState({
    loading: false,
    itemCount: 0,
    errorMessage: "خطای سرور",
    errorStatusCode: 500,
  });
  assert.equal(res.kind, "error");
  assert.equal(res.message, "خطای سرور");
});

test("resolveCycleUiState returns ready when items exist and no error", () => {
  const res = resolveCycleUiState({
    loading: false,
    itemCount: 4,
    errorMessage: null,
  });
  assert.equal(res.kind, "ready");
  assert.equal(res.message, null);
});

test("toPersianDigits converts ASCII digits to Persian digits", () => {
  assert.equal(toPersianDigits("PO-1405-09"), "PO-۱۴۰۵-۰۹");
  assert.equal(toPersianDigits(375), "۳۷۵");
});
