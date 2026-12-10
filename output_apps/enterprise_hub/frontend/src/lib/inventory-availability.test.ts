import assert from "node:assert/strict";
import test from "node:test";

import {
  cardexHrefForSku,
  resolveAvailableQuantity,
  resolveReservedQuantity,
} from "./inventory-availability.ts";

test("resolveAvailableQuantity prefers explicit availableQuantity from backend DTO", () => {
  assert.equal(
    resolveAvailableQuantity({ quantity: 20, reservedQuantity: 5, availableQuantity: 15 }),
    15,
  );
  assert.equal(
    resolveReservedQuantity({ quantity: 20, reservedQuantity: 5, availableQuantity: 15 }),
    5,
  );
});

test("resolveAvailableQuantity falls back to quantity minus reservedQuantity", () => {
  assert.equal(resolveAvailableQuantity({ quantity: 12, reservedQuantity: 4 }), 8);
  assert.equal(resolveAvailableQuantity({ quantity: 10 }), 10);
  assert.equal(resolveAvailableQuantity({ quantity: 3, reservedQuantity: 5 }), 0);
});

test("cardexHrefForSku encodes SKU query param cleanly", () => {
  assert.equal(cardexHrefForSku("SKU-100"), "/app/inventory/reports?sku=SKU-100");
  assert.equal(cardexHrefForSku("A/B 1"), "/app/inventory/reports?sku=A%2FB%201");
  assert.equal(cardexHrefForSku("   "), "/app/inventory/reports");
});
