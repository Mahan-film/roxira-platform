import type { SalesDelivery, SalesOrderStatus, SalesQuotationStatus } from "@/types/sales";

export function buildInvoiceFromDeliveryUrl(
  delivery: Pick<SalesDelivery, "id" | "partyCode">,
): string {
  const params = new URLSearchParams({
    new: "1",
    deliveryId: String(delivery.id),
    partyCode: delivery.partyCode,
  });
  return `/app/invoicing?${params.toString()}`;
}

export function canConvertQuotation(status: SalesQuotationStatus): boolean {
  return status === "DRAFT" || status === "SENT" || status === "ACCEPTED";
}

export function canCreateDeliveryFromOrder(status: SalesOrderStatus): boolean {
  return status === "CONFIRMED" || status === "PARTIALLY_DELIVERED";
}

/**
 * Formats SalesController / SalesDeliveryController / SalesReturnController errors
 * (including HTTP 423 locked period and HTTP 409 stock/conflict) into Persian messages.
 */
export function formatSalesCycleError(statusCode?: number, detailMessage?: string): string {
  const detail = detailMessage?.trim();
  if (statusCode === 423) {
    return detail && detail.length > 0
      ? detail
      : "دوره مالی قفل است یا سال مالی بسته است؛ ثبت یا تغییر سند فروش در این تاریخ مجاز نیست.";
  }
  if (statusCode === 409) {
    return detail && detail.length > 0
      ? detail
      : "مقدار درخواستی با وضعیت فعلی سند یا موجودی کالا تداخل دارد.";
  }
  if (detail && detail.length > 0) {
    return detail;
  }
  return "ارتباط با سرور برقرار نشد. لطفاً چند لحظه بعد دوباره تلاش کنید.";
}
