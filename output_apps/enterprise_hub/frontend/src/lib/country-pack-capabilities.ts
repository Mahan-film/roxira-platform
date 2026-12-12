import { formatMoneyRial } from "./fa-format.ts";
import type { TenantMe } from "../types/tenants.ts";

export interface CountryPackCapabilities {
  countryCode: string;
  bookCurrencyCode: string;
  direction: "rtl" | "ltr";
  supportsJalali: boolean;
  hasEInvoice: boolean;
  hasChequeRail: boolean;
  hasPosTerminal: boolean;
  paymentRails: readonly string[];
}

const E_INVOICE_PACK_CODES = new Set(["IR", "MY", "SA"]);
const CHEQUE_RAIL_PACK_CODES = new Set(["IR"]);
const RTL_LANG_PREFIXES = ["fa", "ar", "he", "ur"];

export function resolveCountryPackCapabilities(
  tenant?: Partial<TenantMe> | null,
): CountryPackCapabilities {
  const countryCode = (tenant?.countryCode ?? "IR").trim().toUpperCase() || "IR";
  const bookCurrencyCode = (tenant?.bookCurrencyCode ?? "IRR").trim().toUpperCase() || "IRR";
  const locale = (tenant?.locale ?? "fa-IR").trim().toLowerCase();
  const defaultCalendar = (tenant?.defaultCalendar ?? "jalali").trim().toLowerCase();

  const direction: "rtl" | "ltr" = RTL_LANG_PREFIXES.some((p) => locale.startsWith(p))
    ? "rtl"
    : "ltr";

  return {
    countryCode,
    bookCurrencyCode,
    direction,
    supportsJalali: defaultCalendar === "jalali",
    hasEInvoice: E_INVOICE_PACK_CODES.has(countryCode),
    hasChequeRail: CHEQUE_RAIL_PACK_CODES.has(countryCode),
    hasPosTerminal: true,
    paymentRails: ["CASH", "CARD", "BANK_TRANSFER"],
  };
}

export function formatPackCapabilitySummary(caps: CountryPackCapabilities): string {
  const parts = [
    caps.bookCurrencyCode,
    caps.supportsJalali ? "تقویم جلالی" : "تقویم میلادی",
  ];
  if (caps.hasEInvoice) {
    parts.push("صورتحساب الکترونیکی فعال");
  }
  return parts.join(" · ");
}

export function formatPackMoney(
  amount: string | number | bigint,
  caps: CountryPackCapabilities,
): string {
  if (caps.bookCurrencyCode === "IRR") {
    return formatMoneyRial(amount);
  }
  const str = typeof amount === "bigint" ? amount.toString() : String(amount);
  return `${str} ${caps.bookCurrencyCode}`;
}
