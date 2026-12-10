import assert from "node:assert/strict";
import test from "node:test";

import {
  buildPosReturnPayload,
  canUseCreditRefund,
  formatPosReturnError,
} from "./pos-return.ts";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

test("buildPosReturnPayload builds valid ORIGINAL return without payments", () => {
  const res = buildPosReturnPayload({
    idempotencyKey: "pos-return-0001",
    invoice: {
      id: VALID_ID,
      status: "PAID",
      customerId: null,
      customerName: "مشتری گذری",
    },
    refund: "ORIGINAL",
    lines: [
      { originalLine: 0, description: "دفترچه", soldQuantity: 3, returnQuantity: 2 },
      { originalLine: 1, description: "خودکار", soldQuantity: 5, returnQuantity: 0 },
    ],
    warehouseId: 4,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.payload.returnOf, { invoiceId: VALID_ID, refund: "ORIGINAL" });
    assert.deepEqual(res.payload.lines, [{ originalLine: 0, quantity: 2 }]);
    assert.equal(res.payload.payments, undefined);
    assert.equal(res.payload.warehouseId, 4);
  }
});

test("buildPosReturnPayload blocks CREDIT refund for walk-in customer", () => {
  const res = buildPosReturnPayload({
    idempotencyKey: "pos-return-0001",
    invoice: {
      id: VALID_ID,
      status: "PAID",
      customerId: null,
      customerName: "مشتری گذری",
    },
    refund: "CREDIT",
    lines: [{ originalLine: 0, description: "دفترچه", soldQuantity: 2, returnQuantity: 1 }],
  });

  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /مشتری گذری/);
  }
});

test("buildPosReturnPayload allows CREDIT refund for known customer", () => {
  const known = {
    id: VALID_ID,
    status: "ISSUED" as const,
    customerId: "22222222-2222-4222-8222-222222222222",
    customerName: "علی رضایی",
  };
  assert.equal(canUseCreditRefund(known), true);

  const res = buildPosReturnPayload({
    idempotencyKey: "pos-return-0002",
    invoice: known,
    refund: "CREDIT",
    lines: [{ originalLine: 0, description: "کالا", soldQuantity: 2, returnQuantity: 1 }],
  });
  assert.equal(res.ok, true);
});

test("buildPosReturnPayload rejects quantity exceeding soldQuantity", () => {
  const res = buildPosReturnPayload({
    idempotencyKey: "pos-return-0001",
    invoice: { id: VALID_ID, status: "PAID", customerId: null, customerName: "مشتری گذری" },
    refund: "ORIGINAL",
    lines: [{ originalLine: 0, description: "کالا", soldQuantity: 2, returnQuantity: 3 }],
  });
  assert.equal(res.ok, false);
});

test("formatPosReturnError maps HTTP 423 locked period to Persian message", () => {
  const msg = formatPosReturnError(423, "Period locked");
  assert.match(msg, /دوره مالی قفل/);
});
