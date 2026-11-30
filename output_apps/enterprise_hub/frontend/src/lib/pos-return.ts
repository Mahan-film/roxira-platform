import type { CreatePosSaleDto, InvoiceResponseDto, PosRefundMode } from "@/types/invoicing";

export interface PosReturnLineSelection {
  originalLine: number;
  description: string;
  soldQuantity: number;
  returnQuantity: number;
}

export interface BuildPosReturnInput {
  idempotencyKey: string;
  invoice: Pick<InvoiceResponseDto, "id" | "status" | "customerName" | "customerId">;
  refund: PosRefundMode;
  lines: ReadonlyArray<PosReturnLineSelection>;
  warehouseId?: number;
}

export type BuildPosReturnResult =
  | { ok: true; payload: CreatePosSaleDto }
  | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Checks whether an invoice belongs to a known (non-walk-in) customer
 * eligible for CREDIT refund mode.
 */
export function canUseCreditRefund(
  invoice: Pick<InvoiceResponseDto, "customerId" | "customerName">,
): boolean {
  if (!invoice.customerId) return false;
  const name = (invoice.customerName ?? "").trim();
  return name.length > 0 && name !== "مشتری گذری";
}

/**
 * Builds and validates a `POST /enterprise-hub/invoicing/pos-sales` return payload
 * (`returnOf`) matching backend `CreatePosSaleDto` and `PosSaleService` rules.
 */
export function buildPosReturnPayload(input: BuildPosReturnInput): BuildPosReturnResult {
  if (!UUID_RE.test(input.invoice.id)) {
    return { ok: false, error: "شناسهٔ صورتحساب فروش اصلی معتبر نیست." };
  }

  if (input.refund === "ORIGINAL" && input.invoice.status !== "PAID") {
    return {
      ok: false,
      error: "بازپرداخت به روش اصلی فقط برای صورتحساب‌های پرداخت‌شده مجاز است.",
    };
  }

  if (input.refund === "CREDIT" && !canUseCreditRefund(input.invoice)) {
    return {
      ok: false,
      error: "بستانکار کردن حساب برای مشتری گذری مجاز نیست؛ روش بازپرداخت اصلی را انتخاب کنید.",
    };
  }

  const selected: Array<{ originalLine: number; quantity: number }> = [];
  for (const line of input.lines) {
    if (!Number.isFinite(line.returnQuantity) || line.returnQuantity < 0) {
      return { ok: false, error: "تعداد برگشتی نمی‌تواند منفی باشد." };
    }
    if (line.returnQuantity === 0) continue;
    if (line.returnQuantity > line.soldQuantity) {
      return {
        ok: false,
        error: `تعداد برگشتی سطر «${line.description}» از تعداد فروش اصلی بیشتر است.`,
      };
    }
    selected.push({
      originalLine: line.originalLine,
      quantity: Math.round(line.returnQuantity * 100) / 100,
    });
  }

  if (selected.length === 0) {
    return { ok: false, error: "حداقل یک سطر با تعداد برگشتی بیشتر از صفر انتخاب کنید." };
  }

  const payload: CreatePosSaleDto = {
    idempotencyKey: input.idempotencyKey,
    returnOf: {
      invoiceId: input.invoice.id,
      refund: input.refund,
    },
    lines: selected,
    ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}),
  };

  return { ok: true, payload };
}

/**
 * Formats POS return API errors with clear Persian messages, including HTTP 423 locked period.
 */
export function formatPosReturnError(statusCode: number | undefined, message?: string): string {
  if (statusCode === 423) {
    return "دوره مالی قفل است و امکان ثبت برگشت از فروش در این تاریخ وجود ندارد.";
  }
  if (message && message.trim().length > 0) {
    return message;
  }
  return "ثبت برگشت از فروش انجام نشد. لطفاً دوباره تلاش کنید.";
}
