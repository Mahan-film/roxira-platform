import type { ForeignCurrency, RevaluationBody, RevaluationItem } from "./api/fx-revaluation-client.ts";
import { isIsoDate } from "./iso-date.ts";
import { rialToMinorString } from "./minor-money.ts";

/**
 * Pure helpers for the currency revaluation page (no React, no network).
 * `bookValueRialMinor` in the form is typed in rial and sent as minor units (x100); the foreign amount is typed in minor units.
 */

export const FOREIGN_CURRENCIES: ReadonlyArray<{ code: ForeignCurrency; label: string }> = [
  { code: "USD", label: "دلار آمریکا" },
  { code: "EUR", label: "یورو" },
  { code: "AED", label: "درهم امارات" },
  { code: "TRY", label: "لیر ترکیه" },
  { code: "CNY", label: "یوان چین" },
  { code: "OMR", label: "ریال عمان" },
  { code: "GBP", label: "پوند بریتانیا" },
];

export const MAX_BALANCES = 100;

export interface BalanceRowInput {
  accountCode: string;
  accountName: string;
  currency: ForeignCurrency;
  foreignAmountMinor: string;
  bookValueRialMinor: string;
  rateRialPerUnit: string;
  isLiability: boolean;
}

export interface RevaluationFormInput {
  period: string;
  date: string;
  rows: BalanceRowInput[];
}

export function emptyRow(): BalanceRowInput {
  return {
    accountCode: "",
    accountName: "",
    currency: "USD",
    foreignAmountMinor: "",
    bookValueRialMinor: "",
    rateRialPerUnit: "",
    isLiability: false,
  };
}

/** Persian and Arabic-Indic digits to ASCII, so pasted amounts pass the backend patterns. */
export function asciiDigits(value: string): string {
  return value.replace(/[۰-۹٠-٩]/g, (ch) => String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(ch) % 10));
}

/** Returns a Persian error message, or null when the form may be submitted. */
export function validateRevaluationForm(input: RevaluationFormInput): string | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(asciiDigits(input.period.trim()))) {
    return "دوره باید به شکل سال-ماه (مثل 1405-08) باشد.";
  }
  if (!isIsoDate(input.date)) return "تاریخ صدور سند را وارد کنید.";
  if (input.rows.length === 0) return "دست‌کم یک حساب ارزی اضافه کنید.";
  if (input.rows.length > MAX_BALANCES) return `حداکثر ${MAX_BALANCES} حساب در هر بار ثبت مجاز است.`;
  const seen = new Set<string>();
  for (const [index, row] of input.rows.entries()) {
    const label = `ردیف ${index + 1}`;
    const code = row.accountCode.trim();
    if (!/^[0-9A-Za-z_-]{2,20}$/.test(code)) return `${label}: کد حساب باید ۲ تا ۲۰ نویسهٔ حرف یا عدد باشد.`;
    if (!row.accountName.trim()) return `${label}: عنوان حساب را وارد کنید.`;
    if (row.accountName.trim().length > 120) return `${label}: عنوان حساب حداکثر ۱۲۰ نویسه است.`;
    if (!/^\d{1,18}$/.test(asciiDigits(row.foreignAmountMinor.trim()))) return `${label}: مبلغ ارزی باید عدد صحیح (واحد جزء) باشد.`;
    const bookMinor = rialToMinorString(row.bookValueRialMinor);
    if (bookMinor === null || bookMinor.length > 18) return `${label}: ارزش دفتری باید مبلغ ریالی نامنفی با حداکثر دو رقم اعشار باشد.`;
    const rate = asciiDigits(row.rateRialPerUnit.trim());
    if (rate && !/^[1-9]\d{0,17}$/.test(rate)) return `${label}: نرخ باید عدد صحیح مثبت باشد.`;
    const key = `${code}:${row.currency}`;
    if (seen.has(key)) return `${label}: این حساب با همین ارز قبلاً آمده است.`;
    seen.add(key);
  }
  return null;
}

export function buildRevaluationBody(input: RevaluationFormInput): RevaluationBody {
  return {
    period: asciiDigits(input.period.trim()),
    date: input.date,
    balances: input.rows.map((row) => {
      const rate = asciiDigits(row.rateRialPerUnit.trim());
      return {
        accountCode: row.accountCode.trim(),
        accountName: row.accountName.trim(),
        currency: row.currency,
        foreignAmountMinor: asciiDigits(row.foreignAmountMinor.trim()),
        bookValueRialMinor: rialToMinorString(row.bookValueRialMinor) ?? "0",
        ...(rate ? { rateRialPerUnit: rate } : {}),
        ...(row.isLiability ? { isLiability: true } : {}),
      };
    }),
  };
}

export function itemTypeLabel(type: RevaluationItem["type"]): string {
  return type === "gain" ? "سود تسعیر" : type === "loss" ? "زیان تسعیر" : "بدون تغییر";
}

/** Net impact in plain words: positive is a gain, negative a loss (integer strings, BigInt-safe). */
export function netImpactLabel(netImpactMinor: string): string {
  try {
    const value = BigInt(netImpactMinor);
    if (value > BigInt(0)) return "سود خالص تسعیر";
    if (value < BigInt(0)) return "زیان خالص تسعیر";
  } catch {
    // fall through to the neutral label
  }
  return "بدون اثر خالص";
}
