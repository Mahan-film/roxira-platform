import { ChartTemplateAccountInfo, ChartTemplateInfo } from '../country-pack.types';
import skr03Data from './data/skr03-chart.v1.json';
import taxCodeData from './data/de-tax-codes.v1.json';

/**
 * German SKR03 chart and VAT code data (slice 1). Pure data plus a thin mapper: no figure lives
 * here; rates are checked against de-vat-data.v1.json by the spec. Rows with verified=false wait for
 * a German tax advisor (see the TODO fields in the JSON).
 */

export type DeTaxDirection = 'output' | 'input' | 'intra_eu_acquisition' | 'reverse_charge_recipient' | 'reverse_charge_supplier';

export interface DeTaxCode {
  readonly code: string;
  readonly name: string;
  readonly direction: DeTaxDirection;
  /** Code of the matching row in de-vat-data.v1.json, or null when no statutory rate row applies (supplier side of §13b). */
  readonly rateRef: string | null;
  /** Decimal string, e.g. "0.19". */
  readonly rate: string;
  readonly legalBasis: string;
  /** SKR03 account codes: net base (revenue or expense), output tax and input tax. */
  readonly accounts: { readonly base: string; readonly outputTax?: string; readonly inputTax?: string };
  /** UStVA Kennzahlen (form line numbers) the amounts flow to: net base, tax, input tax. */
  readonly kennzahlen: { readonly base?: string; readonly tax?: string; readonly inputTax?: string };
  readonly verified: boolean;
  readonly todo: string | null;
}

/** UStVA form year the Kennzahlen were taken from. */
export const DE_USTVA_FORM_YEAR: number = taxCodeData.formYear;

export const DE_TAX_CODES: readonly DeTaxCode[] = taxCodeData.taxCodes as unknown as readonly DeTaxCode[];

export interface Skr03AccountRow {
  readonly code: string;
  readonly name: string;
  readonly accountType: string;
  readonly parentCode: string | null;
  readonly verified?: boolean;
}

export const DE_SKR03_GROUPS: readonly Skr03AccountRow[] = skr03Data.groups;
export const DE_SKR03_ACCOUNTS: readonly Skr03AccountRow[] = skr03Data.accounts;

const groupAccounts: ChartTemplateAccountInfo[] = DE_SKR03_GROUPS.map((g) => ({
  code: g.code,
  name: g.name,
  accountType: g.accountType,
  level: 'GROUP',
  parentCode: g.parentCode,
  reportLine: null,
}));

const leafAccounts: ChartTemplateAccountInfo[] = DE_SKR03_ACCOUNTS.map((a) => ({
  code: a.code,
  name: a.name,
  accountType: a.accountType,
  level: 'TAFSILI',
  parentCode: a.parentCode,
  // HGB §266 / §275 mapping is a later slice.
  reportLine: null,
}));

/** SKR03 (process classification). Group header codes have 1-2 numerals so they never collide with the 4-numeral SKR03 accounts. */
export const DE_SKR03_CHART_TEMPLATE: ChartTemplateInfo = {
  key: skr03Data.key,
  name: skr03Data.name,
  description: 'SKR03 main accounts for small businesses, with the tax accounts used by the German VAT codes. Rows marked unverified await a tax advisor.',
  accounts: [...groupAccounts, ...leafAccounts],
};
