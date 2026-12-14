import { CalendarId, FiscalYearSpec } from '../calendar/calendar.types';
import { PostingRole } from '../posting_rules/constants/posting-roles';

/**
 * The country pack interface (docs/strategy/ADR_GLOBAL_CORE.md, decision 1).
 *
 * A pack is plain, immutable data plus small adapters. It holds no legal figures (those stay in the
 * statutory store, keyed by country) and does no tenant scoping itself (ports take a tenant id and
 * the wrapped repositories enforce it). Nothing in this file may name a country.
 */
export const COUNTRY_PACK_INTERFACE_VERSION = 1;

/** `production` / `beta` packs describe a real country; `test` packs exist only to prove the seam. */
export type CountryPackStatus = 'production' | 'beta' | 'test';

export interface CurrencyInfo {
  /** ISO 4217 code of the country's book currency. */
  code: string;
  /** Digits after the decimal separator in the smallest unit the books keep (0 for the Iranian rial). */
  minorUnits: number;
}

export interface LocaleInfo {
  /** BCP 47 tags, preferred first. */
  languages: readonly string[];
  direction: 'rtl' | 'ltr';
  /** Unicode numbering system used to display digits; stored numbers are always ASCII. */
  displayDigits: string;
  currency: CurrencyInfo;
  /** IANA zone used to turn an instant into a civil date. */
  timeZone: string;
}

export interface CalendarInfo {
  primary: CalendarId;
  /** Default fiscal year of a new tenant in this country. */
  fiscalYear: FiscalYearSpec;
  /** ISO weekdays (Monday 1 .. Sunday 7) that are the weekly rest day(s). */
  weekendDays: readonly number[];
}

/** One account of a chart template, in a shape that does not depend on any persistence class. */
export interface ChartTemplateAccountInfo {
  code: string;
  name: string;
  accountType: string;
  level: string;
  parentCode: string | null;
  reportLine: string | null;
}

export interface ChartTemplateInfo {
  key: string;
  name: string;
  description: string;
  accounts: readonly ChartTemplateAccountInfo[];
}

/** A kind of tax and the statutory keys that parameterise it. Keys only; never values. */
export interface TaxRuleInfo {
  kind: string;
  label: string;
  statutoryKeys: readonly string[];
}

/** A statutory value in force, as read through the pack's port. */
export interface StatutoryValueInfo {
  key: string;
  label: string;
  value: unknown;
  /** ISO date the value took effect. */
  effectiveFrom: string;
  source: string;
  verified: boolean;
}

export interface StatutoryPort {
  /** Keys the statutory store accepts for this country. */
  knownKeys(): readonly string[];
  /**
   * Values in force for a fiscal year, on the last day of fiscal `month` (1..12, default the last).
   * The tenant's own overrides beat platform defaults; scoping is the wrapped repository's job.
   */
  valuesFor(tenantId: string, fiscalYear: number, month?: number): Promise<readonly StatutoryValueInfo[]>;
}

/** Maps an internal invoice to the country's tax-authority packet. Input and output types are the country's own. */
export interface EInvoiceAdapter<Invoice = unknown, Context = unknown, Packet = unknown> {
  /** Name of the scheme, for example the authority's system. */
  scheme: string;
  /** Maps and validates; throws the country's own error type on invalid input. */
  map(invoice: Invoice, context: Context): Packet;
}

/** Statutory payroll values for a fiscal year, in the country's own shape. */
export interface PayrollRulesAdapter<Rates = unknown> {
  ratesFor(tenantId: string, fiscalYear: number, month?: number): Promise<Rates>;
}

export interface ReportPackEntry {
  id: string;
  title: string;
  /** What the report is taken over. */
  period: 'point' | 'month' | 'quarter' | 'season' | 'year' | 'range';
  /** API route relative to the service root, so the UI can list the pack's reports. */
  route: string;
}

/**
 * Payment rail configuration (T156): routes payment methods (card, DuitNow QR, e-wallets,
 * marketplaces) to rail-specific clearing accounts in the country's chart of accounts.
 */
export interface PaymentRailConfig {
  /** Unique identifier of the rail, e.g. 'card', 'duitnow', 'ewallet', 'shopee', 'tiktok', 'grabfood'. */
  readonly id: string;
  /** Human-readable display label. */
  readonly name: string;
  /** Payment method aliases mapped to this rail (case-insensitive in matching), e.g. ['CARD', 'POS'], ['DUITNOW', 'DUITNOW_QR']. */
  readonly methods: readonly string[];
  /** Posting role for the rail's clearing account. */
  readonly clearingRole: PostingRole;
  /** Default account code in the country's chart of accounts (e.g. '11310', '11320', '1015'). */
  readonly defaultAccountCode: string;
  /** Posting role for transaction fees / merchant discount rate (MDR) (default: 'payment_fee' or 'bank_fee'). */
  readonly feeRole?: PostingRole;
  /** Posting role for marketplace / platform commissions (default: 'platform_commission'). */
  readonly commissionRole?: PostingRole;
  /** Posting role for SST / VAT on processing fees & commissions (default: 'vat_input'). */
  readonly taxRole?: PostingRole;
}

/** 10-point CountryPack extension contract: entity/branch/cost-center hooks & statutory valuation profiles. */
export type FxValuationStandard = 'IFRS_IAS21' | 'HGB_256A' | 'LOCAL_GAAP';
export type SequencePartitionKey = 'tenant_id' | 'company_id' | 'branch_id' | 'doc_type' | 'fiscal_year';

export interface EntityDimensionHook {
  /** Legal-entity key scope (`company_id` alongside `tenant_id`, Refs #1649). */
  readonly companyIdColumn: 'company_id';
  readonly requireCompanyId: boolean;
  readonly branchIdColumn: 'branch_id';
  readonly requireBranchId: boolean;
}

export interface CostCenterDimensionHook {
  /** Primary cost-center dimension slot (`KOST1`). */
  readonly kost1Key: string;
  /** Secondary cost-object dimension slot (`KOST2`). */
  readonly kost2Key?: string;
  readonly maxLength: number;
  readonly requiredOnPnL: boolean;
}

export interface CountryPackExtensions {
  /** 1. Statutory chart & report mapping profile. */
  readonly chartMapping: { readonly scheme: string; readonly defaultChartKey: string };
  /** 2. Tax & withholding engine profile. */
  readonly taxEngine: { readonly regime: string; readonly supportsReverseCharge: boolean };
  /** 3. E-invoice & fiscal transmission profile. */
  readonly eInvoiceProfile: { readonly format: string; readonly cancelWindowHours: number };
  /** 4. Statutory payroll & social-security export profile. */
  readonly payrollProfile: { readonly exportFormat: string; readonly usesCumulativeTax: boolean };
  /** 5. FX & period-end valuation standard (`IAS 21` symmetric vs `HGB §256a` imparity). */
  readonly valuationStandard: {
    readonly standard: FxValuationStandard;
    readonly dayOneAutoReversal: boolean;
    readonly recognizeUnrealizedGains: boolean;
  };
  /** 6. Legal-entity & branch dimension hooks (`company_id` / `branch_id`). */
  readonly entityDimensionHooks: EntityDimensionHook;
  /** 7. Analytic cost-center dimension hooks (`KOST1` / `KOST2`). */
  readonly dimensionHooks: CostCenterDimensionHook;
  /** 8. Gapless fiscal numbering & immutability lock policy. */
  readonly numberingPolicy: {
    readonly partitionBy: readonly SequencePartitionKey[];
    readonly immutableAfterPost: boolean;
  };
  /** 9. Payment-rail clearing policy. */
  readonly paymentRailPolicy: { readonly settlementLagDays: number; readonly splitFeesOnClear: boolean };
  /** 10. Statutory archive, retention & audit export policy. */
  readonly archivePolicy: { readonly retentionYears: number; readonly auditFormat: string };
}

export interface CountryPack {
  interfaceVersion: number;
  /** Semantic version of this pack's own content. */
  version: string;
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  name: string;
  status: CountryPackStatus;
  locale: LocaleInfo;
  calendars: CalendarInfo;
  chartTemplates: readonly ChartTemplateInfo[];
  taxRules: readonly TaxRuleInfo[];
  statutory: StatutoryPort;
  /** Payment rails and their clearing accounts configured in the pack (T156). */
  readonly paymentRails?: readonly PaymentRailConfig[];
  /** Optional 10-point extension contract with entity/branch and KOST1/KOST2 hooks. */
  readonly extensions?: CountryPackExtensions;
  /** Absent when the country has no e-invoice scheme in the product. */
  eInvoice?: EInvoiceAdapter;
  /** Absent when the country has no payroll rules in the product. */
  payroll?: PayrollRulesAdapter;
  reportPack: readonly ReportPackEntry[];
}

export class CountryPackError extends Error {}
export class CountryPackNotFoundError extends CountryPackError {}
export class CountryPackUnsupportedError extends CountryPackError {}
