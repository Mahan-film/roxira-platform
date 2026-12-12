import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildInvoiceFromDeliveryUrl,
  canConvertQuotation,
  canCreateDeliveryFromOrder,
  formatSalesCycleError,
} from "./sales-cycle-ui.ts";

const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");

describe("sales-cycle-ui helpers", () => {
  it("builds invoice-from-delivery URL with encoded params", () => {
    const url = buildInvoiceFromDeliveryUrl({ id: 42, partyCode: "C-100" });
    assert.equal(url, "/app/invoicing?new=1&deliveryId=42&partyCode=C-100");
  });

  it("allows converting draft/sent/accepted quotations only", () => {
    assert.equal(canConvertQuotation("DRAFT"), true);
    assert.equal(canConvertQuotation("SENT"), true);
    assert.equal(canConvertQuotation("ACCEPTED"), true);
    assert.equal(canConvertQuotation("CONVERTED"), false);
    assert.equal(canConvertQuotation("CANCELLED"), false);
  });

  it("allows creating delivery only for confirmed or partially delivered orders", () => {
    assert.equal(canCreateDeliveryFromOrder("CONFIRMED"), true);
    assert.equal(canCreateDeliveryFromOrder("PARTIALLY_DELIVERED"), true);
    assert.equal(canCreateDeliveryFromOrder("DRAFT"), false);
    assert.equal(canCreateDeliveryFromOrder("DELIVERED"), false);
  });

  it("maps HTTP 423 locked period and 409 conflicts to Persian messages", () => {
    assert.match(formatSalesCycleError(423), /دوره مالی قفل/);
    assert.match(formatSalesCycleError(409), /تداخل/);
    assert.equal(formatSalesCycleError(423, "دوره بسته است"), "دوره بسته است");
    assert.match(formatSalesCycleError(500), /ارتباط با سرور/);
  });

  it("uses logical CSS properties and exposes S3 data-testid hooks across sales UI", () => {
    const files = [
      "src/app/app/sales/page.tsx",
      "src/app/app/sales/returns/page.tsx",
      "src/components/sales/sales-order-detail-drawer.tsx",
      "src/components/sales/quotation-detail-drawer.tsx",
      "src/components/sales/delivery-detail-drawer.tsx",
      "src/components/sales/delivery-create-drawer.tsx",
      "src/components/sales/price-tiers-tab.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(FRONTEND_ROOT, rel), "utf8");
      assert.equal(
        /\b(ml-|mr-|pl-|pr-|text-left|text-right|right-3|left-3)\b/.test(src),
        false,
        `${rel} contains physical CSS directional class`,
      );
    }
    const returnsSrc = readFileSync(resolve(FRONTEND_ROOT, "src/app/app/sales/returns/page.tsx"), "utf8");
    assert.ok(returnsSrc.includes("formatMoneyRial(result.finalPayable)"));

    const salesSrc = readFileSync(resolve(FRONTEND_ROOT, "src/app/app/sales/page.tsx"), "utf8");
    for (const id of [
      "sales-cycle-page",
      "sales-search-input",
      "sales-orders-table",
      "sales-quotations-table",
      "sales-deliveries-table",
    ]) {
      assert.ok(salesSrc.includes(id), `missing data-testid ${id}`);
    }
  });
});
