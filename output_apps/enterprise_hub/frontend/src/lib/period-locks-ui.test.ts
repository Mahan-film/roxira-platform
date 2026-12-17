import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  buildLockBody,
  isDateLocked,
  isIsoDate,
  lockStatusLabel,
  sortLocks,
  validateLockForm,
  validateUnlockReason,
} from "./period-locks-ui.ts";

test("isIsoDate accepts real calendar days only", () => {
  assert.equal(isIsoDate("2026-03-31"), true);
  assert.equal(isIsoDate("2026-02-30"), false);
  assert.equal(isIsoDate("2026-3-1"), false);
  assert.equal(isIsoDate(""), false);
});

test("validateLockForm checks both dates and their order", () => {
  assert.ok(validateLockForm({ periodStart: "", periodEnd: "2026-03-31", reason: "" }));
  assert.ok(validateLockForm({ periodStart: "2026-01-01", periodEnd: "", reason: "" }));
  assert.ok(validateLockForm({ periodStart: "2026-04-01", periodEnd: "2026-03-31", reason: "" }));
  assert.equal(validateLockForm({ periodStart: "2026-01-01", periodEnd: "2026-01-01", reason: "" }), null);
  assert.ok(validateLockForm({ periodStart: "2026-01-01", periodEnd: "2026-03-31", reason: "x".repeat(201) }));
});

test("validateUnlockReason needs at least five characters", () => {
  assert.ok(validateUnlockReason("  abc "));
  assert.equal(validateUnlockReason("دلیل کافی"), null);
});

test("buildLockBody omits an empty reason and trims a given one", () => {
  assert.deepEqual(buildLockBody({ periodStart: "2026-01-01", periodEnd: "2026-03-31", reason: "  " }), {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  assert.equal(buildLockBody({ periodStart: "2026-01-01", periodEnd: "2026-03-31", reason: " بستن فصل " }).reason, "بستن فصل");
});

test("sortLocks puts active locks first, newest period first", () => {
  const sorted = sortLocks([
    { id: 1, active: false, periodStart: "2026-07-01", periodEnd: "2026-09-30" },
    { id: 2, active: true, periodStart: "2026-01-01", periodEnd: "2026-03-31" },
    { id: 3, active: true, periodStart: "2026-04-01", periodEnd: "2026-06-30" },
  ]);
  assert.deepEqual(sorted.map((l) => l.id), [3, 2, 1]);
});

test("isDateLocked ignores unlocked rows and is inclusive", () => {
  const locks = [
    { active: true, periodStart: "2026-01-01", periodEnd: "2026-03-31" },
    { active: false, periodStart: "2026-04-01", periodEnd: "2026-06-30" },
  ];
  assert.equal(isDateLocked("2026-03-31", locks), true);
  assert.equal(isDateLocked("2026-05-01", locks), false);
});

test("lockStatusLabel is Persian", () => {
  assert.equal(lockStatusLabel({ active: true }), "قفل");
  assert.equal(lockStatusLabel({ active: false }), "بازگشایی‌شده");
});
