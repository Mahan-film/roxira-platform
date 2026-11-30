import type { StockItem } from "@/types/inventory";

type StockAvailabilityInput = Pick<StockItem, "quantity" | "reservedQuantity" | "availableQuantity">;

/**
 * Returns the sellable/available quantity for a stock item, falling back to
 * `max(0, quantity - reservedQuantity)` if the API payload omitted `availableQuantity`.
 */
export function resolveAvailableQuantity(item: StockAvailabilityInput): number {
  if (typeof item.availableQuantity === "number" && Number.isFinite(item.availableQuantity)) {
    return item.availableQuantity;
  }
  const reserved =
    typeof item.reservedQuantity === "number" && Number.isFinite(item.reservedQuantity)
      ? item.reservedQuantity
      : 0;
  return Math.max(0, item.quantity - reserved);
}

/**
 * Returns the reserved quantity for a stock item.
 */
export function resolveReservedQuantity(item: StockAvailabilityInput): number {
  if (typeof item.reservedQuantity === "number" && Number.isFinite(item.reservedQuantity)) {
    return item.reservedQuantity;
  }
  return Math.max(0, item.quantity - resolveAvailableQuantity(item));
}

/**
 * Builds the `/app/inventory/reports` cardex URL for a stock item SKU.
 */
export function cardexHrefForSku(sku: string): string {
  const trimmed = sku.trim();
  if (!trimmed) return "/app/inventory/reports";
  return `/app/inventory/reports?sku=${encodeURIComponent(trimmed)}`;
}
