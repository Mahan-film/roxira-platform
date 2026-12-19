import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { formatCurrencyMinor } from '../../accounting/money';
import { TenantScope } from '../../access/services/tenant-scope';
import { DEFAULT_TAX_TREATMENT_RULES } from './default-tax-treatment-rules';
import {
  ALL_EU_MEMBER_STATES,
  ResolveTaxTreatmentInput,
  ResolvedTaxTreatment,
  TaxCalculationResult,
  TaxTreatmentMatrixRule,
  ViesCacheRecord,
  ViesFallbackState,
  ViesVerificationStatus,
  ViesVerifierFn,
  assertValidCountryCode,
  assertValidIsoDate,
  assertValidMatrixRule,
  assertValidTenantId,
} from './tax-treatment-matrix.types';
import { ViesVerificationCache } from './vies-verification.cache';

export const VIES_VERIFIER_TOKEN = Symbol('VIES_VERIFIER_TOKEN');
export const VIES_CACHE_TOKEN = Symbol('VIES_CACHE_TOKEN');

const BASIS_POINTS_DENOMINATOR = 10000n;
const HALF_BASIS_POINT_OFFSET = 5000n;

/**
 * Effective-Dated Tax-Treatment Matrix & Tenant-Isolated VIES Cache Service.
 *
 * Invariants:
 * - Tax jurisdiction comes strictly from `sellerJurisdiction` (seller/pack config), NEVER from
 *   `invoiceCurrency` (#1288).
 * - Every rule carries `sourceUrl`, `asOf`, and `verified` provenance (#1143).
 * - All rate & tax math uses pure bigint minor units (zero float math).
 * - Missing/invalid `tenantId`, `sellerJurisdiction`, `customerCountry`, or `invoiceIssueDate`
 *   fails closed with BadRequestException.
 * - VIES outages never crash checkout; they deterministically apply the conservative fallback
 *   rule with mandatory legal invoice notice and compliance review flag.
 */
@Injectable()
export class TaxTreatmentMatrixService {
  private readonly rules: TaxTreatmentMatrixRule[] = [];
  private readonly viesCache: ViesVerificationCache;
  private readonly viesVerifier: ViesVerifierFn;

  constructor(
    @Optional() private readonly tenantScope?: TenantScope,
    @Optional() @Inject(VIES_CACHE_TOKEN) viesCache?: ViesVerificationCache,
    @Optional() @Inject(VIES_VERIFIER_TOKEN) viesVerifier?: ViesVerifierFn,
  ) {
    this.viesCache = viesCache ?? new ViesVerificationCache();
    this.viesVerifier =
      viesVerifier ??
      (async () => ({
        status: 'UNAVAILABLE',
        reason: 'No VIES upstream verifier configured.',
      }));

    for (const rule of DEFAULT_TAX_TREATMENT_RULES) {
      assertValidMatrixRule(rule);
      this.rules.push(rule);
    }
  }

  /** Register or replace an effective-dated rule (validating provenance fields). */
  registerRule(rule: TaxTreatmentMatrixRule): void {
    assertValidMatrixRule(rule);
    const existingIdx = this.rules.findIndex((r) => r.id === rule.id);
    if (existingIdx >= 0) {
      this.rules[existingIdx] = rule;
    } else {
      this.rules.push(rule);
    }
  }

  /** Read-only snapshot of all registered rules. */
  listRules(): readonly TaxTreatmentMatrixRule[] {
    return [...this.rules];
  }

  /**
   * Resolve the effective-dated tax treatment for an invoice.
   * When `tenantScope` is injected, executes the lookup inside `tenantScope.run(tenantId, ...)`.
   */
  async resolve(
    input: ResolveTaxTreatmentInput,
    overrideVerifier?: ViesVerifierFn,
  ): Promise<ResolvedTaxTreatment> {
    const tenantId = assertValidTenantId(input.tenantId);
    const sellerJurisdiction = assertValidCountryCode(
      input.sellerJurisdiction,
      'sellerJurisdiction',
    );
    const customerCountry = assertValidCountryCode(
      input.customerCountry,
      'customerCountry',
    );
    const issueDate = assertValidIsoDate(
      input.invoiceIssueDate,
      'invoiceIssueDate',
    );

    const execute = () =>
      this.resolveScoped({
        ...input,
        tenantId,
        sellerJurisdiction,
        customerCountry,
        invoiceIssueDate: issueDate,
        overrideVerifier,
      });

    if (this.tenantScope) {
      return this.tenantScope.run(tenantId, async () => execute());
    }
    return execute();
  }

  private async resolveScoped(
    input: ResolveTaxTreatmentInput & { overrideVerifier?: ViesVerifierFn },
  ): Promise<ResolvedTaxTreatment> {
    const auditTags: string[] = ['JURISDICTION_FROM_PACK'];
    const mandatoryNotices: string[] = [];

    if (input.invoiceCurrency && input.invoiceCurrency.trim()) {
      auditTags.push('CURRENCY_INDEPENDENT_JURISDICTION');
    }

    // Handle explicit Malaysian Service Tax exemption for domestic B2B supplies.
    if (
      input.sellerJurisdiction === 'MY' &&
      input.customerCountry === 'MY' &&
      input.customerType === 'B2B' &&
      input.myServiceTaxExempt === true
    ) {
      auditTags.push('MY_SST_EXEMPT_FLAG');
      return {
        ruleId: 'my-domestic-b2b-exempt',
        sellerJurisdiction: 'MY',
        customerCountry: 'MY',
        customerType: 'B2B',
        regime: 'MY_SERVICE_TAX_EXEMPT',
        taxCode: 'MY-SST-EXEMPT',
        taxName: 'Malaysian Service Tax — Exempt',
        rateBps: 0n,
        isReverseCharge: false,
        myServiceTaxApplicable: false,
        viesStatus: 'NOT_APPLICABLE',
        staleWhileUnavailable: false,
        complianceReviewRequired: false,
        auditTags,
        mandatoryNotices: [
          'Exempt from Service Tax under Schedule 1 of Service Tax (Person Exempted from Payment of Tax) Order 2018.',
        ],
        effectiveFrom: '2018-09-01',
        sourceUrl: 'https://mysst.customs.gov.my',
        asOf: '2026-11-21',
        verified: false,
        invoiceCurrency: input.invoiceCurrency?.trim().toUpperCase(),
      };
    }

    const isCrossBorderEuB2B =
      input.customerType === 'B2B' &&
      input.customerCountry !== input.sellerJurisdiction &&
      ALL_EU_MEMBER_STATES.has(input.customerCountry);

    let viesStatus: ViesVerificationStatus = 'NOT_APPLICABLE';
    let viesRecord: ViesCacheRecord | undefined;
    let viesFallbackState: ViesFallbackState | undefined;

    if (isCrossBorderEuB2B) {
      const verifier = input.overrideVerifier ?? this.viesVerifier;
      viesRecord = await this.viesCache.verify({
        tenantId: input.tenantId,
        vatId: input.customerVatId,
        expectedCountry: input.customerCountry,
        verifier,
      });
      viesStatus = viesRecord.status;

      if (viesRecord.status === 'VERIFIED') {
        auditTags.push('VIES_VERIFIED');
      } else if (viesRecord.status === 'INVALID') {
        viesFallbackState = 'INVALID';
        auditTags.push('VIES_INVALID_FALLBACK');
      } else {
        viesFallbackState = 'UNAVAILABLE_FALLBACK';
        auditTags.push('VIES_UNAVAILABLE_FALLBACK');
        if (viesRecord.staleWhileUnavailable) {
          auditTags.push('VIES_STALE_WHILE_UNAVAILABLE');
        }
        if (viesRecord.previousVerifiedAtMs !== undefined) {
          auditTags.push('VIES_PRIOR_VERIFIED_STALE');
        }
      }
    }

    const rule = this.selectRule({
      sellerJurisdiction: input.sellerJurisdiction,
      customerCountry: input.customerCountry,
      customerType: input.customerType,
      issueDate: input.invoiceIssueDate,
      viesStatus,
      viesFallbackState,
    });

    if (rule.mandatoryNotice) {
      mandatoryNotices.push(rule.mandatoryNotice);
    }

    let complianceReviewRequired = rule.requiresComplianceReview;
    if (
      rule.regime === 'NON_EU_EXPORT_ZERO_RATED' ||
      rule.regime === 'GCC_EXPORT_ZERO_RATED'
    ) {
      if (input.customsExportProofVerified === false) {
        complianceReviewRequired = true;
        auditTags.push('MISSING_EXPORT_CUSTOMS_PROOF');
        mandatoryNotices.push(
          'Export customs/place-of-supply proof not yet verified; flagged for compliance review.',
        );
      }
    }

    if (!rule.verified) {
      auditTags.push('RULE_REQUIRES_PRIMARY_CHECK');
    }

    if (viesStatus === 'UNAVAILABLE_FALLBACK') {
      complianceReviewRequired = true;
      if (viesRecord?.previousVerifiedAtMs !== undefined) {
        mandatoryNotices.push(
          'Prior cached VIES verification existed within stale window; recorded for audit trail during VIES outage.',
        );
      }
    }

    return {
      ruleId: rule.id,
      sellerJurisdiction: input.sellerJurisdiction,
      customerCountry: input.customerCountry,
      customerType: input.customerType,
      regime: rule.regime,
      taxCode: rule.taxCode,
      taxName: rule.taxName,
      rateBps: rule.rateBps,
      isReverseCharge: rule.isReverseCharge,
      myServiceTaxApplicable: rule.myServiceTaxApplicable,
      viesStatus,
      staleWhileUnavailable: viesRecord?.staleWhileUnavailable ?? false,
      normalizedVatId: viesRecord?.normalizedVatId || undefined,
      consultationNumber:
        viesRecord?.consultationNumber ?? viesRecord?.previousConsultationNumber,
      complianceReviewRequired,
      auditTags,
      mandatoryNotices,
      effectiveFrom: rule.effectiveFrom,
      effectiveTo: rule.effectiveTo,
      sourceUrl: rule.sourceUrl,
      asOf: rule.asOf,
      verified: rule.verified,
      invoiceCurrency: input.invoiceCurrency?.trim().toUpperCase(),
    };
  }

  private selectRule(params: {
    sellerJurisdiction: string;
    customerCountry: string;
    customerType: 'B2B' | 'B2C';
    issueDate: string;
    viesStatus: ViesVerificationStatus;
    viesFallbackState?: ViesFallbackState;
  }): TaxTreatmentMatrixRule {
    const isCustomerEu = ALL_EU_MEMBER_STATES.has(params.customerCountry);

    const candidates = this.rules.filter((rule) => {
      if (rule.sellerJurisdiction !== params.sellerJurisdiction) return false;
      if (rule.customerType !== params.customerType) return false;
      if (params.issueDate < rule.effectiveFrom) return false;
      if (rule.effectiveTo && params.issueDate > rule.effectiveTo) return false;

      // Match destination country scope: exact > EU_MEMBER > NON_EU
      const countryMatches =
        rule.customerCountry === params.customerCountry ||
        (rule.customerCountry === 'EU_MEMBER' && isCustomerEu) ||
        (rule.customerCountry === 'NON_EU' && !isCustomerEu);
      if (!countryMatches) return false;

      // VIES gating when rule specifies verification or fallback state
      if (rule.requiresVerifiedVatId && params.viesStatus !== 'VERIFIED') {
        return false;
      }
      if (
        rule.viesFallbackState !== undefined &&
        rule.viesFallbackState !== params.viesFallbackState
      ) {
        return false;
      }
      // Do not match a reverse-charge-only rule on fallback states
      if (
        params.viesFallbackState !== undefined &&
        !rule.viesFallbackState &&
        rule.requiresVerifiedVatId
      ) {
        return false;
      }
      return true;
    });

    if (candidates.length === 0) {
      throw new BadRequestException(
        `No effective tax treatment rule for seller=${params.sellerJurisdiction}, customer=${params.customerCountry}, type=${params.customerType}, date=${params.issueDate}, vies=${params.viesStatus}.`,
      );
    }

    candidates.sort((a, b) => {
      // 1. Exact destination country beats category matches
      const aExact = a.customerCountry === params.customerCountry ? 1 : 0;
      const bExact = b.customerCountry === params.customerCountry ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;

      // 2. Exact VIES fallback state beats generic rule
      const aFb =
        params.viesFallbackState && a.viesFallbackState === params.viesFallbackState
          ? 1
          : 0;
      const bFb =
        params.viesFallbackState && b.viesFallbackState === params.viesFallbackState
          ? 1
          : 0;
      if (aFb !== bFb) return bFb - aFb;

      // 3. Most recent effectiveFrom wins
      const effCmp = b.effectiveFrom.localeCompare(a.effectiveFrom);
      if (effCmp !== 0) return effCmp;

      // 4. Deterministic tie-breaker
      return a.id.localeCompare(b.id);
    });

    return candidates[0];
  }

  /**
   * Pure bigint minor-unit tax calculation (half-away-from-zero).
   * Zero floating-point arithmetic; supports 0-, 2-, and 3-decimal ISO currencies.
   */
  calculateTaxMinor(
    netMinor: bigint,
    treatment: ResolvedTaxTreatment,
    currencyCode: string,
  ): TaxCalculationResult {
    const normalizedCurrency = currencyCode.trim().toUpperCase();
    let taxMinor = 0n;
    if (!treatment.isReverseCharge && treatment.rateBps > 0n) {
      const negative = netMinor < 0n;
      const absNet = negative ? -netMinor : netMinor;
      const absTax =
        (absNet * treatment.rateBps + HALF_BASIS_POINT_OFFSET) /
        BASIS_POINTS_DENOMINATOR;
      taxMinor = negative ? -absTax : absTax;
    }
    const grossMinor = netMinor + taxMinor;

    return {
      netMinor,
      taxMinor,
      grossMinor,
      rateBps: treatment.rateBps,
      currencyCode: normalizedCurrency,
      formattedNet: formatCurrencyMinor(netMinor, normalizedCurrency),
      formattedTax: formatCurrencyMinor(taxMinor, normalizedCurrency),
      formattedGross: formatCurrencyMinor(grossMinor, normalizedCurrency),
    };
  }
}
