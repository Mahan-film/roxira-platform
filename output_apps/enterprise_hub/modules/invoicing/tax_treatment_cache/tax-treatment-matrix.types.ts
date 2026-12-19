import { BadRequestException } from '@nestjs/common';
import { EU_MEMBER_STATES as NON_DE_EU_MEMBER_STATES } from '../../country_packs/de/de-vat';

export type CustomerType = 'B2B' | 'B2C';

export type ViesVerificationStatus =
  | 'VERIFIED'
  | 'INVALID'
  | 'UNAVAILABLE_FALLBACK'
  | 'NOT_APPLICABLE';

export type ViesFallbackState = 'INVALID' | 'UNAVAILABLE_FALLBACK';

export type TaxRegimeCategory =
  | 'DOMESTIC_B2B'
  | 'DOMESTIC_B2C'
  | 'INTRA_EU_B2B_REVERSE_CHARGE'
  | 'INTRA_EU_B2B_UNVERIFIED_FALLBACK'
  | 'INTRA_EU_B2C'
  | 'NON_EU_EXPORT_ZERO_RATED'
  | 'MY_SERVICE_TAX_B2B'
  | 'MY_SERVICE_TAX_B2C'
  | 'MY_SERVICE_TAX_EXEMPT'
  | 'GCC_DOMESTIC'
  | 'GCC_EXPORT_ZERO_RATED';

/**
 * Full EU-27 member state set (derived from country_packs/de/de-vat plus DE).
 */
export const ALL_EU_MEMBER_STATES: ReadonlySet<string> = new Set([
  'DE',
  ...NON_DE_EU_MEMBER_STATES,
]);

/**
 * Effective-dated tax-treatment matrix rule.
 * Every rule carries provenance (`sourceUrl`, `asOf`, `verified`) per R31 / #1143.
 * Rates are strict bigint basis points (e.g. 1900n = 19.00%, 800n = 8.00%, 500n = 5.00%).
 */
export interface TaxTreatmentMatrixRule {
  readonly id: string;
  readonly sellerJurisdiction: string;
  /** Specific ISO-2 code, `'EU_MEMBER'`, or `'NON_EU'`. */
  readonly customerCountry: string;
  readonly customerType: CustomerType;
  readonly regime: TaxRegimeCategory;
  readonly requiresVerifiedVatId?: boolean;
  readonly viesFallbackState?: ViesFallbackState;
  readonly myServiceTaxApplicable: boolean;
  readonly isReverseCharge: boolean;
  readonly taxCode: string;
  readonly taxName: string;
  readonly rateBps: bigint;
  readonly mandatoryNotice?: string;
  readonly requiresComplianceReview: boolean;
  /** Inclusive ISO date `YYYY-MM-DD`. */
  readonly effectiveFrom: string;
  /** Inclusive ISO date `YYYY-MM-DD`, omitted when open-ended. */
  readonly effectiveTo?: string;
  /** Primary or official reference URL documenting the rule. */
  readonly sourceUrl: string;
  /** Date (`YYYY-MM-DD`) when the rule entry was recorded or checked. */
  readonly asOf: string;
  /** True only when verified against primary legislation; false when primary check is pending. */
  readonly verified: boolean;
}

export type ViesUpstreamResult =
  | { readonly status: 'VERIFIED'; readonly consultationNumber?: string }
  | { readonly status: 'INVALID'; readonly reason: string }
  | { readonly status: 'UNAVAILABLE'; readonly reason: string };

export type ViesVerifierFn = (
  normalizedVatId: string,
  memberState: string,
) => Promise<ViesUpstreamResult>;

export interface ViesCacheRecord {
  readonly tenantId: string;
  readonly normalizedVatId: string;
  readonly memberState: string;
  readonly status: 'VERIFIED' | 'INVALID' | 'UNAVAILABLE_FALLBACK';
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
  readonly staleWhileUnavailable: boolean;
  readonly consultationNumber?: string;
  readonly errorReason?: string;
  readonly previousVerifiedAtMs?: number;
  readonly previousConsultationNumber?: string;
}

export interface ViesCacheConfig {
  readonly verifiedTtlMs?: number;
  readonly invalidTtlMs?: number;
  readonly unavailableTtlMs?: number;
  readonly maxStaleWindowMs?: number;
  readonly maxEntries?: number;
  readonly nowFn?: () => number;
}

export interface ResolveTaxTreatmentInput {
  readonly tenantId: string;
  /** Seller tax jurisdiction taken strictly from seller/pack configuration, never from currency. */
  readonly sellerJurisdiction: string;
  /** Invoice currency for auditing only; never used to infer tax jurisdiction (#1288). */
  readonly invoiceCurrency?: string;
  readonly customerCountry: string;
  readonly customerType: CustomerType;
  /** Invoice issue date (`YYYY-MM-DD`) used for effective-dated rule lookup. */
  readonly invoiceIssueDate: string;
  readonly customerVatId?: string | null;
  readonly myServiceTaxExempt?: boolean;
  readonly customsExportProofVerified?: boolean;
}

export interface ResolvedTaxTreatment {
  readonly ruleId: string;
  readonly sellerJurisdiction: string;
  readonly customerCountry: string;
  readonly customerType: CustomerType;
  readonly regime: TaxRegimeCategory;
  readonly taxCode: string;
  readonly taxName: string;
  readonly rateBps: bigint;
  readonly isReverseCharge: boolean;
  readonly myServiceTaxApplicable: boolean;
  readonly viesStatus: ViesVerificationStatus;
  readonly staleWhileUnavailable: boolean;
  readonly normalizedVatId?: string;
  readonly consultationNumber?: string;
  readonly complianceReviewRequired: boolean;
  readonly auditTags: readonly string[];
  readonly mandatoryNotices: readonly string[];
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
  readonly sourceUrl: string;
  readonly asOf: string;
  readonly verified: boolean;
  readonly invoiceCurrency?: string;
}

export interface TaxCalculationResult {
  readonly netMinor: bigint;
  readonly taxMinor: bigint;
  readonly grossMinor: bigint;
  readonly rateBps: bigint;
  readonly currencyCode: string;
  readonly formattedNet: string;
  readonly formattedTax: string;
  readonly formattedGross: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/;

/** Fail-closed UUID validation matching TenantScope isolation contract. */
export function assertValidTenantId(tenantId: string | null | undefined): string {
  const normalized = (tenantId ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(normalized)) {
    throw new BadRequestException(
      'TaxTreatmentMatrix requires a valid tenant UUID.',
    );
  }
  return normalized;
}

/** Fail-closed ISO-2 country code normalization. */
export function assertValidCountryCode(
  code: string | null | undefined,
  fieldName: string,
): string {
  const normalized = (code ?? '').trim().toUpperCase();
  if (!ISO_COUNTRY_PATTERN.test(normalized)) {
    throw new BadRequestException(
      `Invalid ${fieldName}: expected ISO-2 country code, received "${code ?? ''}".`,
    );
  }
  return normalized;
}

/** Fail-closed calendar date validation for `YYYY-MM-DD`. */
export function assertValidIsoDate(
  date: string | null | undefined,
  fieldName: string,
): string {
  const normalized = (date ?? '').trim();
  const match = ISO_DATE_PATTERN.exec(normalized);
  if (!match) {
    throw new BadRequestException(
      `Invalid ${fieldName}: expected YYYY-MM-DD, received "${date ?? ''}".`,
    );
  }
  const year = BigInt(match[1]);
  const month = BigInt(match[2]);
  const day = BigInt(match[3]);
  if (month < 1n || month > 12n || day < 1n || day > 31n) {
    throw new BadRequestException(
      `Invalid ${fieldName}: calendar date out of range "${normalized}".`,
    );
  }
  const probe = new Date(
    Date.UTC(parseInt(match[1], 10), parseInt(match[2], 10) - 1, parseInt(match[3], 10)),
  );
  if (
    BigInt(probe.getUTCFullYear()) !== year ||
    BigInt(probe.getUTCMonth() + 1) !== month ||
    BigInt(probe.getUTCDate()) !== day
  ) {
    throw new BadRequestException(
      `Invalid ${fieldName}: non-existent calendar date "${normalized}".`,
    );
  }
  return normalized;
}

/** Structural validation for a tax-treatment matrix rule (enforces #1143 provenance). */
export function assertValidMatrixRule(rule: TaxTreatmentMatrixRule): void {
  if (!rule.id || !rule.id.trim()) {
    throw new BadRequestException('Tax treatment rule requires a non-empty id.');
  }
  assertValidCountryCode(rule.sellerJurisdiction, 'rule.sellerJurisdiction');
  if (
    rule.customerCountry !== 'EU_MEMBER' &&
    rule.customerCountry !== 'NON_EU'
  ) {
    assertValidCountryCode(rule.customerCountry, 'rule.customerCountry');
  }
  assertValidIsoDate(rule.effectiveFrom, 'rule.effectiveFrom');
  if (rule.effectiveTo !== undefined) {
    assertValidIsoDate(rule.effectiveTo, 'rule.effectiveTo');
    if (rule.effectiveTo < rule.effectiveFrom) {
      throw new BadRequestException(
        `Rule ${rule.id}: effectiveTo (${rule.effectiveTo}) precedes effectiveFrom (${rule.effectiveFrom}).`,
      );
    }
  }
  assertValidIsoDate(rule.asOf, 'rule.asOf');
  if (!rule.sourceUrl || !/^https?:\/\/\S+$/i.test(rule.sourceUrl.trim())) {
    throw new BadRequestException(
      `Rule ${rule.id}: sourceUrl must be a valid http(s) URL.`,
    );
  }
  if (typeof rule.verified !== 'boolean') {
    throw new BadRequestException(
      `Rule ${rule.id}: verified flag must be a boolean.`,
    );
  }
  if (rule.rateBps < 0n || rule.rateBps > 10000n) {
    throw new BadRequestException(
      `Rule ${rule.id}: rateBps must be between 0n and 10000n.`,
    );
  }
}

export function normalizeVatId(vatId: string | null | undefined): string {
  return (vatId ?? '').replace(/[\s.-]/g, '').toUpperCase();
}
