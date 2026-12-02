import type { CreateReturnBody } from "./api/sales-returns-client.ts";
import { isIsoDate } from "./iso-date.ts";

/** Pure helpers for the sales-returns page (no React, no network). */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReturnLineInput {
  deliveryLineId: string;
  quantity: string;
}

export interface ReturnFormInput {
  invoiceId: string;
  returnDate: string;
  lines: ReturnLineInput[];
}

export const emptyReturnLine = (): ReturnLineInput => ({ deliveryLineId: "", quantity: "" });

function ascii(value: string): string {
  return value.replace(/[۰-۹٠-٩]/g, (ch) => String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(ch) % 10)).replace(/[٫,]/g, ".");
}

/** Positive quantity with at most two decimals, e.g. "2" or "2.50". */
export function isValidQuantity(value: string): boolean {
  const v = ascii(value.trim());
  return /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0;
}

/** Returns a Persian error message, or null when the return may be submitted. */
export function validateReturnForm(input: ReturnFormInput): string | null {
  if (!UUID.test(input.invoiceId.trim())) return "شناسهٔ صورتحساب فروش (UUID) را درست وارد کنید.";
  if (!isIsoDate(input.returnDate)) return "تاریخ برگشت را وارد کنید.";
  if (input.lines.length === 0) return "دست‌کم یک خط برگشتی لازم است.";
  const seen = new Set<number>();
  for (const [index, line] of input.lines.entries()) {
    const label = `خط ${index + 1}`;
    const id = ascii(line.deliveryLineId.trim());
    if (!/^[1-9]\d*$/.test(id)) return `${label}: شناسهٔ خط حواله باید عدد صحیح مثبت باشد.`;
    if (!isValidQuantity(line.quantity)) return `${label}: مقدار باید مثبت و حداکثر با دو رقم اعشار باشد.`;
    if (seen.has(Number(id))) return `${label}: این خط حواله تکراری است.`;
    seen.add(Number(id));
  }
  return null;
}

export function buildReturnBody(input: ReturnFormInput, idempotencyKey: string): CreateReturnBody {
  return {
    returnDate: input.returnDate,
    idempotencyKey,
    lines: input.lines.map((line) => ({
      deliveryLineId: Number(ascii(line.deliveryLineId.trim())),
      quantity: ascii(line.quantity.trim()),
    })),
  };
}
