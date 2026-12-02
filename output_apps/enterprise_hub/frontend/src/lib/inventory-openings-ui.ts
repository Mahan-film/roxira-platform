import type { OpeningLineBody, OpeningProblemCode, OpeningReview } from "./api/inventory-openings-client.ts";

/** Pure helpers for the opening-stock page (no React, no network). */

export const PROBLEM_LABELS: Record<OpeningProblemCode, string> = {
  UNKNOWN_SKU: "کد کالا در فهرست نیست",
  DUPLICATE_SKU: "کد کالا تکراری است",
  BAD_QUANTITY: "مقدار نامعتبر",
  MISSING_COST: "بهای واحد وارد نشده",
  ALREADY_HAS_STOCK: "این کالا از قبل موجودی دارد",
};

export function problemLabel(code: OpeningProblemCode): string {
  return PROBLEM_LABELS[code] ?? code;
}

function ascii(value: string): string {
  return value.replace(/[۰-۹٠-٩]/g, (ch) => String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(ch) % 10)).replace(/[٫]/g, ".");
}

const TWO_DECIMALS = /^-?\d+(\.\d{1,2})?$/;

export interface ParsedLines {
  lines: OpeningLineBody[];
  errors: string[];
}

/**
 * Parses pasted rows "sku, quantity, unitCost" (comma, semicolon or tab separated). A first row whose quantity is
 * not a number is treated as a header. Quantity and cost may have at most two decimals, like the backend DTO.
 */
export function parseOpeningLines(text: string): ParsedLines {
  const lines: OpeningLineBody[] = [];
  const errors: string[] = [];
  const rows = text.split(/\r?\n/).map((row) => row.trim());
  let first = true;
  rows.forEach((row, index) => {
    if (!row) return;
    const cells = row.split(/[,;\t]/).map((cell) => ascii(cell.trim()));
    if (first) {
      first = false;
      if (cells.length >= 2 && !/^-?\d/.test(cells[1])) return; // header row
    }
    const [sku = "", quantity = "", unitCost = ""] = cells;
    const label = `سطر ${index + 1}`;
    if (!sku) return void errors.push(`${label}: کد کالا خالی است.`);
    if (sku.length > 64) return void errors.push(`${label}: کد کالا بیش از ۶۴ نویسه است.`);
    if (!TWO_DECIMALS.test(quantity)) return void errors.push(`${label}: مقدار باید عدد با حداکثر دو رقم اعشار باشد.`);
    const cost = unitCost === "" ? "0" : unitCost;
    if (!/^\d+(\.\d{1,2})?$/.test(cost)) return void errors.push(`${label}: بهای واحد باید عدد نامنفی با حداکثر دو رقم اعشار باشد.`);
    // The opening-balance DTO (modules/inventory/dto/opening-balance.dto.ts) takes unitCost as a number; `cost` is regex-checked above to <= 2 decimals.
    lines.push({ sku, quantity: Number(quantity), unitCost: Number(cost) }); // nosemgrep: enterprise-hub-money-as-number
  });
  return { lines, errors };
}

export interface DraftFormInput {
  toWarehouseId: string;
  docDate: string;
  note: string;
}

export function validateDraftForm(input: DraftFormInput): string | null {
  if (!/^[1-9]\d*$/.test(input.toWarehouseId.trim())) return "انبار را انتخاب کنید.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.docDate)) return "تاریخ مبنای موجودی را وارد کنید.";
  if (input.note.length > 512) return "یادداشت حداکثر ۵۱۲ نویسه است.";
  return null;
}

export function buildDraftBody(input: DraftFormInput): { toWarehouseId: number; docDate: string; note?: string } {
  const note = input.note.trim();
  return { toWarehouseId: Number(input.toWarehouseId.trim()), docDate: input.docDate, ...(note ? { note } : {}) };
}

/** Post needs the line count and total value the user just saw in the review. */
export function postBody(review: Pick<OpeningReview, "lineCount" | "totalValue">): { lineCount: number; totalValue: number } {
  return { lineCount: review.lineCount, totalValue: review.totalValue };
}

export type OpeningStep = "lines" | "review" | "post" | "done";

/** Which step the user is on, from the backend review state. */
export function openingStep(review: Pick<OpeningReview, "status" | "lineCount" | "reviewed" | "canPost">): OpeningStep {
  if (review.status === "POSTED") return "done";
  if (review.lineCount === 0) return "lines";
  return review.canPost ? "post" : "review";
}

export const STEP_LABELS: Record<OpeningStep, string> = {
  lines: "۱. سطرها را وارد کنید",
  review: "۲. مشکلات را رفع و بازبینی را تأیید کنید",
  post: "۳. ثبت نهایی",
  done: "ثبت شد",
};
