import { apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/enterprise-hub/sales/invoices`;

export interface ReturnLineBody {
  deliveryLineId: number;
  /** Decimal string with at most two fractional digits. */
  quantity: string;
}

export interface CreateReturnBody {
  lines: ReturnLineBody[];
  returnDate: string;
  idempotencyKey?: string;
}

/** Mirrors ReturnResponseDto (modules/sales/returns/dto/sales-return.dto.ts). */
export interface SalesReturn {
  id: string;
  taxInvoiceNumber: string;
  relatedInvoiceId: string;
  items: Array<{ deliveryLineId: number; quantity: number }>;
  finalPayable: number;
  status: string;
}

/** ثبت برگشت کالا از حواله تحویل — POST /enterprise-hub/sales/invoices/:invoiceId/returns (module: invoicing, action: create) */
export function createSalesReturn(invoiceId: string, body: CreateReturnBody, signal?: AbortSignal): Promise<SalesReturn> {
  return apiRequest<SalesReturn>(`${BASE}/${encodeURIComponent(invoiceId)}/returns`, { method: "POST", body, signal });
}
