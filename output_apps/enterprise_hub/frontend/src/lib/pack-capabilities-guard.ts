import type { TenantMe } from "@/types/tenants";

export type TenantPackProfile = TenantMe & {
  countryCode?: string;
  packVersion?: string;
  bookCurrencyCode?: string;
  defaultCalendar?: string;
  locale?: string;
};

export interface PackUiCapabilities {
  countryCode: string;
  bookCurrencyCode: string;
  defaultCalendar: "JALALI" | "GREGORIAN";
  direction: "rtl" | "ltr";
  supportsJalali: boolean;
  supportsEInvoice: boolean;
  supportsVatCycle: boolean;
}

const DEFAULT_PACK_CODE = "IR";
const DEFAULT_CURRENCY_CODE = "IRR";

/**
 * Resolves UI capabilities and text direction from the active tenant's pack profile.
 * Defaults to the default pack ("IR" / "IRR" / JALALI / rtl) when optional metadata is omitted.
 */
export function resolvePackUiCapabilities(
  tenant?: TenantPackProfile | null,
): PackUiCapabilities {
  const countryCode = (tenant?.countryCode ?? DEFAULT_PACK_CODE).trim().toUpperCase() || DEFAULT_PACK_CODE;
  const bookCurrencyCode =
    (tenant?.bookCurrencyCode ?? DEFAULT_CURRENCY_CODE).trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const locale = (tenant?.locale ?? "").trim().toLowerCase();

  const isDefaultPack = countryCode === DEFAULT_PACK_CODE;
  const defaultCalendar: "JALALI" | "GREGORIAN" =
    tenant?.defaultCalendar === "GREGORIAN"
      ? "GREGORIAN"
      : tenant?.defaultCalendar === "JALALI"
        ? "JALALI"
        : isDefaultPack
          ? "JALALI"
          : "GREGORIAN";

  const isLtrLocale = locale.startsWith("en") || locale.startsWith("de") || locale.startsWith("fr");
  const direction: "rtl" | "ltr" = isLtrLocale
    ? "ltr"
    : locale.startsWith("fa") || locale.startsWith("ar") || isDefaultPack
      ? "rtl"
      : "ltr";

  return {
    countryCode,
    bookCurrencyCode,
    defaultCalendar,
    direction,
    supportsJalali: defaultCalendar === "JALALI",
    supportsEInvoice: isDefaultPack,
    supportsVatCycle: true,
  };
}

/**
 * Formats a concise localized summary of active pack capabilities for page headers.
 */
export function formatPackUiBadge(caps: PackUiCapabilities): string {
  const calendarLabel = caps.supportsJalali ? "جلالی" : "میلادی";
  const eInvoiceLabel = caps.supportsEInvoice ? "صورتحساب الکترونیکی فعال" : "صورتحساب استاندارد";
  return `بسته ${caps.countryCode} · ${caps.bookCurrencyCode} · تقویم ${calendarLabel} · ${eInvoiceLabel}`;
}
