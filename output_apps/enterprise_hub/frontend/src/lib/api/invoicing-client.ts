import {
  CreateInvoiceDto,
  CreatePosSaleDto,
  GrossProfitReportQueryDto,
  GrossProfitReportResponse,
  PosSaleResponse,
  PosSyncResult,
  SyncPosSalesDto,
  InvoiceResponseDto,
  PaginatedInvoiceResponse,
  QueryInvoiceDto,
  UpdateInvoiceDto,
} from "@/types/invoicing";
import { apiDownloadWithParams, apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH, INVOICING_RESOURCE_PATH } from "@/lib/api/config";

// از پروکسی هم‌مبدأ next.config.ts (`rewrites`) عبور می‌کند تا مشکل CORS
// رخ ندهد و آدرس واقعی سرویس NestJS در کد سمت مرورگر افشا نشود.
const INVOICING_ENDPOINT = `${API_PROXY_BASE_PATH}/${INVOICING_RESOURCE_PATH}`;

/**
 * صدور صورتحساب مالیاتی جدید.
 * منطبق با `InvoicingController.create` (POST /enterprise-hub/invoicing).
 * مالیات ۱۰٪ و جمع‌بندی مبالغ در سمت سرور بازمحاسبه می‌شوند.
 */
export async function createInvoice(
  payload: CreateInvoiceDto,
  signal?: AbortSignal,
): Promise<InvoiceResponseDto> {
  return apiRequest<InvoiceResponseDto>(INVOICING_ENDPOINT, {
    method: "POST",
    body: payload,
    signal,
  });
}

/**
 * دریافت فهرست صفحه‌بندی‌شده صورتحساب‌ها.
 * منطبق با `InvoicingController.findAll` (GET /enterprise-hub/invoicing).
 */
export async function listInvoices(
  params: QueryInvoiceDto = {},
  signal?: AbortSignal,
): Promise<PaginatedInvoiceResponse> {
  return apiRequest<PaginatedInvoiceResponse>(INVOICING_ENDPOINT, {
    method: "GET",
    searchParams: {
      page: params.page,
      limit: params.limit,
      status: params.status,
      taxInvoiceNumber: params.taxInvoiceNumber,
      search: params.search,
      currency: params.currency,
    },
    signal,
  });
}

/**
 * دریافت یک صورتحساب بر اساس شناسه.
 * منطبق با `InvoicingController.findOne` (GET /enterprise-hub/invoicing/:id).
 */
export async function getInvoice(
  id: string,
  signal?: AbortSignal,
): Promise<InvoiceResponseDto> {
  return apiRequest<InvoiceResponseDto>(`${INVOICING_ENDPOINT}/${id}`, {
    method: "GET",
    signal,
  });
}

/**
 * ویرایش صورتحساب.
 * منطبق با `InvoicingController.update` (PATCH /enterprise-hub/invoicing/:id).
 */
export async function updateInvoice(
  id: string,
  payload: UpdateInvoiceDto,
  signal?: AbortSignal,
): Promise<InvoiceResponseDto> {
  return apiRequest<InvoiceResponseDto>(`${INVOICING_ENDPOINT}/${id}`, {
    method: "PATCH",
    body: payload,
    signal,
  });
}

/**
 * ثبت پرداخت صورتحساب.
 * منطبق با `InvoicingController.pay` (PATCH /enterprise-hub/invoicing/:id/pay).
 */
export async function payInvoice(
  id: string,
  signal?: AbortSignal,
): Promise<InvoiceResponseDto> {
  return apiRequest<InvoiceResponseDto>(
    `${INVOICING_ENDPOINT}/${id}/pay`,
    { method: "PATCH", signal },
  );
}

/**
 * ابطال صورتحساب.
 * منطبق با `InvoicingController.cancel` (PATCH /enterprise-hub/invoicing/:id/cancel).
 */
export async function cancelInvoice(
  id: string,
  signal?: AbortSignal,
): Promise<InvoiceResponseDto> {
  return apiRequest<InvoiceResponseDto>(
    `${INVOICING_ENDPOINT}/${id}/cancel`,
    {
      method: "PATCH",
      signal,
    },
  );
}

/**
 * فروش سریع (صندوق) با کلید یکتا — POST /enterprise-hub/invoicing/pos-sales.
 * تکرار همان درخواست با همان کلید، همان صورتحساب را برمی‌گرداند.
 */
export async function createPosSale(
  payload: CreatePosSaleDto,
  signal?: AbortSignal,
): Promise<PosSaleResponse> {
  return apiRequest<PosSaleResponse>(`${INVOICING_ENDPOINT}/pos-sales`, {
    method: "POST",
    body: payload,
    signal,
  });
}

/**
 * همگام‌سازی دسته‌ای فروش‌های آفلاین پایانه — POST /enterprise-hub/invoicing/pos-sales/sync.
 */
export async function syncPosSales(
  payload: SyncPosSalesDto,
  signal?: AbortSignal,
): Promise<PosSyncResult> {
  return apiRequest<PosSyncResult>(`${INVOICING_ENDPOINT}/pos-sales/sync`, {
    method: "POST",
    body: payload,
    signal,
  });
}

/** دریافت گزارش سود ناخالص به تفکیک فاکتور، کالا یا مشتری — GET /enterprise-hub/invoicing/reports/gross-profit */
export async function getGrossProfitReport(
  query: GrossProfitReportQueryDto,
  signal?: AbortSignal,
): Promise<GrossProfitReportResponse> {
  return apiRequest<GrossProfitReportResponse>(`${INVOICING_ENDPOINT}/reports/gross-profit`, {
    method: "GET",
    searchParams: {
      groupBy: query.groupBy,
      from: query.from,
      to: query.to,
    },
    signal,
  });
}

export interface PurchasesReportRow {
  key: string;
  label: string;
  quantity?: string | number;
  netAmount: string;
  vatAmount: string;
  totalAmount: string;
}

export interface PurchasesReportResponse {
  groupBy: "item" | "supplier" | "invoice";
  rows: PurchasesReportRow[];
  totalNet: string;
  totalVat: string;
  totalAmount: string;
}

/** دریافت گزارش خرید به تفکیک کالا، تأمین‌کننده یا فاکتور — GET /enterprise-hub/invoicing/reports/purchases */
export async function getPurchasesReport(
  query: { groupBy: "item" | "supplier" | "invoice"; from?: string; to?: string },
  signal?: AbortSignal,
): Promise<PurchasesReportResponse> {
  return apiRequest<PurchasesReportResponse>(`${INVOICING_ENDPOINT}/reports/purchases`, {
    method: "GET",
    searchParams: {
      groupBy: query.groupBy,
      from: query.from,
      to: query.to,
    },
    signal,
  });
}

export type SalesReportGroupBy = "item" | "customer" | "salesperson";

export interface SalesReportForeignNet {
  currency: string;
  net: number | string;
}

export interface SalesReportGroup {
  key: string;
  quantity: string;
  net: number | string;
  vat: number | string;
  foreign: SalesReportForeignNet[];
}

export interface SalesReportResponse {
  groupBy: SalesReportGroupBy;
  from: string | null;
  to: string | null;
  branchId: string | null;
  groups: SalesReportGroup[];
}

/** دریافت گزارش فروش به تفکیک کالا، مشتری یا فروشنده — GET /enterprise-hub/invoicing/reports/sales */
export async function getSalesReport(
  query: { groupBy: SalesReportGroupBy; from?: string; to?: string; branchId?: string },
  signal?: AbortSignal,
): Promise<SalesReportResponse> {
  return apiRequest<SalesReportResponse>(`${INVOICING_ENDPOINT}/reports/sales`, {
    method: "GET",
    searchParams: {
      groupBy: query.groupBy,
      from: query.from,
      to: query.to,
      branchId: query.branchId,
    },
    signal,
  });
}

/** دریافت فایل خروجی گزارش فروش — GET /enterprise-hub/invoicing/reports/sales?format=xlsx|pdf */
export async function downloadSalesReport(query: {
  groupBy: SalesReportGroupBy;
  from?: string;
  to?: string;
  branchId?: string;
  format: "xlsx" | "pdf";
}): Promise<void> {
  const blob = await apiDownloadWithParams(`${INVOICING_ENDPOINT}/reports/sales`, {
    groupBy: query.groupBy,
    from: query.from,
    to: query.to,
    branchId: query.branchId,
    format: query.format,
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `sales-by-${query.groupBy}.${query.format}`;
  link.click();
  URL.revokeObjectURL(url);
}
