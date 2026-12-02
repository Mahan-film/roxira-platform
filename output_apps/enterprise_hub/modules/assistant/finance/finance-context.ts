import { AuthenticatedRequest } from '../../auth/guards/jwt-auth.guard';
import { EU_MEMBER_STATES } from '../../country_packs/de/de-vat';
import { CountryPack } from '../../country_packs/country-pack.types';
import { requireTenantId } from '../../tenants/tenant-context';

/** Languages the finance assistant answers in. Packs list BCP 47 tags; only the base language is used. */
export const FINANCE_LANGUAGES = ['fa', 'de', 'en'] as const;
export type FinanceLanguage = (typeof FINANCE_LANGUAGES)[number];

/**
 * What the finance assistant needs to know about the country pack of the tenant. All of it comes from
 * the server-resolved pack (never from the model or the client). Only the answer language may be
 * hinted by the client, and only as one of FINANCE_LANGUAGES.
 */
export interface FinanceContext {
  /** From the verified JWT only. */
  tenantId: string;
  language: FinanceLanguage;
  direction: 'rtl' | 'ltr';
  /** ISO 4217 code of the ledger currency of the pack. */
  currency: string;
  /** IANA zone used to turn "today" into a civil date. */
  timeZone: string;
  calendar: 'jalali' | 'gregorian';
  /** Locale tag the client should use for Intl number and date formatting. */
  numberLocale: string;
  packCountry: string | null;
  /** The company is in an EU member state: only EU-resident, no-training AI providers may see its data. */
  euTenant: boolean;
}

/** Used when no pack is bound to the request (the platform default pack). */
const DEFAULT_CONTEXT = {
  language: 'fa' as FinanceLanguage,
  direction: 'rtl' as const,
  currency: 'IRR',
  timeZone: 'Asia/Tehran',
  calendar: 'jalali' as const,
  numberLocale: 'fa-IR',
};

export function baseLanguage(tag: string | undefined): FinanceLanguage | null {
  const base = (tag ?? '').toLowerCase().split('-')[0];
  return (FINANCE_LANGUAGES as readonly string[]).includes(base) ? (base as FinanceLanguage) : null;
}

/**
 * Builds the context. `pack` is the resolved country pack of the tenant (null = platform default).
 * `hint` is the language choice of the client; it is honoured only when it is a supported language.
 */
export function buildFinanceContext(
  request: AuthenticatedRequest,
  pack: CountryPack | null | undefined,
  hint?: string,
): FinanceContext {
  const tenantId = requireTenantId(request);
  if (!pack) {
    return { tenantId, ...DEFAULT_CONTEXT, language: baseLanguage(hint) ?? DEFAULT_CONTEXT.language, packCountry: null, euTenant: false };
  }
  const packLanguage = baseLanguage(pack.locale.languages[0]) ?? 'en';
  return {
    tenantId,
    language: baseLanguage(hint) ?? packLanguage,
    direction: pack.locale.direction,
    currency: pack.locale.currency.code,
    timeZone: pack.locale.timeZone,
    calendar: pack.calendars.primary === 'jalali' ? 'jalali' : 'gregorian',
    numberLocale: pack.locale.languages[0] ?? 'en',
    packCountry: pack.country,
    // EU_MEMBER_STATES leaves out DE (it lists the other member states), so DE is added here.
    euTenant: pack.country === 'DE' || EU_MEMBER_STATES.has(pack.country),
  };
}
