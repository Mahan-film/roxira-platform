export interface InvoiceDeliveryLineDraft {
  deliveryLineId: number;
  sku: string;
  deliveredQty: number;
  quantity: string;
}

const PERSIAN_TO_ASCII: Record<string, string> = {
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
  "٫": ".",
};

function normaliseDecimal(raw: string): string {
  return raw
    .trim()
    .replace(/[۰-۹٠-٩٫]/g, (ch) => PERSIAN_TO_ASCII[ch] ?? ch);
}

export function isValidDeliveryInvoiceQty(raw: string): boolean {
  const s = normaliseDecimal(raw);
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return false;
  return Number(s) > 0;
}

export function buildInvoiceFromDeliveryPayload(input: {
  invoiceDate: string;
  idempotencyKey?: string;
  lines: InvoiceDeliveryLineDraft[];
}):
  | {
      ok: true;
      payload: {
        invoiceDate: string;
        idempotencyKey?: string;
        deliveryLines: Array<{ deliveryLineId: number; quantity: string }>;
      };
    }
  | { ok: false; error: string } {
  const date = input.invoiceDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, error: "تاریخ صورتحساب را با قالب معتبر انتخاب کنید." };
  }

  const deliveryLines: Array<{ deliveryLineId: number; quantity: string }> = [];
  for (const line of input.lines) {
    const qty = normaliseDecimal(line.quantity);
    if (qty === "" || qty === "0" || qty === "0.0" || qty === "0.00") {
      continue;
    }
    if (!isValidDeliveryInvoiceQty(qty)) {
      return { ok: false, error: `مقدار صورتحساب برای کالای ${line.sku} نامعتبر است.` };
    }
    if (Number(qty) > line.deliveredQty) {
      return {
        ok: false,
        error: `مقدار صورتحساب برای کالای ${line.sku} نمی‌تواند بیش از مقدار تحویل‌شده باشد.`,
      };
    }
    deliveryLines.push({ deliveryLineId: line.deliveryLineId, quantity: qty });
  }

  if (deliveryLines.length === 0) {
    return { ok: false, error: "حداقل یک سطر حواله با مقدار مثبت انتخاب کنید." };
  }

  const key = input.idempotencyKey?.trim();
  return {
    ok: true,
    payload: {
      invoiceDate: date,
      ...(key ? { idempotencyKey: key } : {}),
      deliveryLines,
    },
  };
}

export function formatBackordersError(statusCode?: number, detailMessage?: string): string {
  const detail = detailMessage?.trim();
  if (statusCode === 423) {
    return detail && detail.length > 0
      ? detail
      : "دوره مالی قفل است یا سال مالی بسته است؛ صدور صورتحساب از حواله در این تاریخ مجاز نیست.";
  }
  if (statusCode === 409) {
    return detail && detail.length > 0
      ? detail
      : "مقدار درخواستی بیش از باقی‌مانده قابل صورتحساب است.";
  }
  if (detail && detail.length > 0) {
    return detail;
  }
  return "ارتباط با سرور برقرار نشد. لطفاً چند لحظه بعد دوباره تلاش کنید.";
}
