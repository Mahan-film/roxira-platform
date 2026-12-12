import { parseDecimalToScaledBigInt } from "../components/purchasing/purchasing-format.ts";
import type {
  ConvertPurchaseRequestDto,
  PurchaseRequestLine,
  PurchaseRequestStatus,
} from "../types/purchasing.ts";

export const PURCHASE_REQUEST_STATUS_META: Record<
  PurchaseRequestStatus,
  { label: string; variant: "default" | "secondary" | "outline" }
> = {
  OPEN: { label: "باز", variant: "outline" },
  ORDERED: { label: "تبدیل‌شده به سفارش", variant: "default" },
  CANCELLED: { label: "لغوشده", variant: "secondary" },
};

export interface PurchaseRequestDraftLine {
  sku: string;
  quantity: string;
}

export function parsePurchaseRequestLinesInput(
  rows: PurchaseRequestDraftLine[],
): { lines: PurchaseRequestLine[]; error?: string } {
  const lines: PurchaseRequestLine[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const sku = rows[i]?.sku.trim() ?? "";
    const qtyRaw = rows[i]?.quantity.trim() ?? "";
    if (!sku && !qtyRaw) continue;
    if (!sku) {
      return { lines: [], error: `کد کالا (SKU) در ردیف ${i + 1} الزامی است.` };
    }
    const scaledQty = parseDecimalToScaledBigInt(qtyRaw, 2);
    if (scaledQty === null || scaledQty <= 0n) {
      return { lines: [], error: `تعداد معتبر در ردیف ${i + 1} وارد کنید.` };
    }
    lines.push({ sku, quantity: scaledQty.toString() });
  }
  if (lines.length === 0) {
    return { lines: [], error: "حداقل یک قلم کالا با تعداد مثبت وارد کنید." };
  }
  return { lines };
}

export function buildConvertRequestPayload(input: {
  supplierCode: string;
  warehouseIdRaw?: string;
  orderDate: string;
  lines: PurchaseRequestLine[];
  unitPriceRials: Record<string, string>;
}): { payload?: ConvertPurchaseRequestDto; error?: string } {
  const supplierCode = input.supplierCode.trim();
  if (!supplierCode) {
    return { error: "کد تأمین‌کننده برای تبدیل درخواست به سفارش الزامی است." };
  }
  const orderDate = input.orderDate.trim();
  if (!orderDate) {
    return { error: "تاریخ سفارش الزامی است." };
  }

  let warehouseId: number | undefined;
  const whRaw = input.warehouseIdRaw?.trim() ?? "";
  if (whRaw) {
    const parsedWh = Number(whRaw);
    if (!Number.isInteger(parsedWh) || parsedWh <= 0) {
      return { error: "شناسه انبار باید عدد صحیح مثبت باشد." };
    }
    warehouseId = parsedWh;
  }

  const prices: Record<string, string> = {};
  for (const line of input.lines) {
    const priceRaw = input.unitPriceRials[line.sku] ?? "";
    const minorUnits = parseDecimalToScaledBigInt(priceRaw, 2);
    if (minorUnits === null || minorUnits <= 0n) {
      return { error: `قیمت واحد (ریال) برای کالای ${line.sku} الزامی است.` };
    }
    prices[line.sku] = minorUnits.toString();
  }

  return {
    payload: {
      supplierCode,
      ...(warehouseId !== undefined ? { warehouseId } : {}),
      orderDate,
      prices,
    },
  };
}

export function formatPurchaseRequestError(err: unknown): string {
  const status =
    typeof err === "object" && err !== null && "statusCode" in err
      ? (err as { statusCode?: unknown }).statusCode
      : undefined;
  const msg = err instanceof Error ? err.message : "";
  if (status === 423 || msg.includes("423") || /locked|قفل|بسته/i.test(msg)) {
    return "دوره مالی انتخاب‌شده قفل است و ثبت یا تغییر درخواست خرید امکان‌پذیر نیست (۴۲۳).";
  }
  if (status === 409 || msg.includes("409") || /conflict|already|تکراری|تبدیل/i.test(msg)) {
    return msg || "وضعیت فعلی درخواست خرید اجازهٔ انجام این عملیات را نمی‌دهد (۴۰۹).";
  }
  return msg || "خطا در پردازش درخواست خرید";
}
