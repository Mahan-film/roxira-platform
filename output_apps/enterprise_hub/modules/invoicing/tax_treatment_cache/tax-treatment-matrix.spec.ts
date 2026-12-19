import { BadRequestException } from '@nestjs/common';
import { TenantScope } from '../../access/services/tenant-scope';
import {
  DEFAULT_TAX_TREATMENT_RULES,
  TaxTreatmentMatrixService,
  ViesUpstreamResult,
  ViesVerificationCache,
  ViesVerifierFn,
  assertValidMatrixRule,
} from './index';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function createClock(startMs = Date.parse('2026-11-21T10:00:00Z')) {
  let now = startMs;
  return {
    nowFn: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createFakeTenantScope() {
  const calls: string[] = [];
  const scope = {
    run: jest.fn(
      async <T>(tenantId: string, fn: (manager: unknown) => Promise<T>) => {
        calls.push(tenantId);
        return fn({});
      },
    ),
  };
  return { scope: scope as unknown as TenantScope, mock: scope.run, calls };
}

describe('TaxTreatmentMatrixService & ViesVerificationCache', () => {
  describe('rule provenance invariants (#1143)', () => {
    it('ensures every default rule has valid sourceUrl, asOf, verified flag, and bigint rateBps', () => {
      expect(DEFAULT_TAX_TREATMENT_RULES.length).toBeGreaterThan(20);
      for (const rule of DEFAULT_TAX_TREATMENT_RULES) {
        expect(() => assertValidMatrixRule(rule)).not.toThrow();
        expect(rule.sourceUrl).toMatch(/^https?:\/\//);
        expect(rule.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(typeof rule.verified).toBe('boolean');
        expect(typeof rule.rateBps).toBe('bigint');
      }
    });

    it('rejects custom rules missing sourceUrl or with inverted effective dates', () => {
      const service = new TaxTreatmentMatrixService();
      expect(() =>
        service.registerRule({
          ...DEFAULT_TAX_TREATMENT_RULES[0],
          id: 'bad-url',
          sourceUrl: '',
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.registerRule({
          ...DEFAULT_TAX_TREATMENT_RULES[0],
          id: 'bad-dates',
          effectiveFrom: '2026-06-01',
          effectiveTo: '2026-05-31',
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.registerRule({
          ...DEFAULT_TAX_TREATMENT_RULES[0],
          id: 'bad-rate',
          rateBps: 10001n,
        }),
      ).toThrow(BadRequestException);
    });
  });

  describe('effective-dated mid-year statutory rate transitions', () => {
    it('resolves Germany DE 19% -> 16% -> 19% across 2020 mid-year transition', async () => {
      const service = new TaxTreatmentMatrixService();

      const before = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'DE',
        customerType: 'B2B',
        invoiceIssueDate: '2020-06-30',
      });
      const startH2 = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'DE',
        customerType: 'B2B',
        invoiceIssueDate: '2020-07-01',
      });
      const endH2 = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'DE',
        customerType: 'B2C',
        invoiceIssueDate: '2020-12-31',
      });
      const after = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'DE',
        customerType: 'B2B',
        invoiceIssueDate: '2021-01-01',
      });

      expect(before.rateBps).toBe(1900n);
      expect(startH2.rateBps).toBe(1600n);
      expect(startH2.taxCode).toBe('DE-VAT-STD-16');
      expect(endH2.rateBps).toBe(1600n);
      expect(after.rateBps).toBe(1900n);
    });

    it('resolves Malaysia SST 6% -> 8% and exemption flag', async () => {
      const service = new TaxTreatmentMatrixService();

      const oldRate = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        customerCountry: 'MY',
        customerType: 'B2B',
        invoiceIssueDate: '2024-02-29',
      });
      const newRate = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        customerCountry: 'MY',
        customerType: 'B2B',
        invoiceIssueDate: '2024-03-01',
      });
      const exempt = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        customerCountry: 'MY',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
        myServiceTaxExempt: true,
      });

      expect(oldRate.rateBps).toBe(600n);
      expect(oldRate.myServiceTaxApplicable).toBe(true);
      expect(newRate.rateBps).toBe(800n);
      expect(newRate.myServiceTaxApplicable).toBe(true);
      expect(exempt.rateBps).toBe(0n);
      expect(exempt.myServiceTaxApplicable).toBe(false);
      expect(exempt.regime).toBe('MY_SERVICE_TAX_EXEMPT');
    });

    it('resolves GCC mid-year statutory rate changes (SA 5% -> 15%, BH 5% -> 10%, OM 5%)', async () => {
      const service = new TaxTreatmentMatrixService();

      const saBefore = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'SA',
        customerCountry: 'SA',
        customerType: 'B2B',
        invoiceIssueDate: '2020-06-30',
      });
      const saAfter = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'SA',
        customerCountry: 'SA',
        customerType: 'B2B',
        invoiceIssueDate: '2020-07-01',
      });
      const bhBefore = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'BH',
        customerCountry: 'BH',
        customerType: 'B2B',
        invoiceIssueDate: '2021-12-31',
      });
      const bhAfter = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'BH',
        customerCountry: 'BH',
        customerType: 'B2B',
        invoiceIssueDate: '2022-01-01',
      });
      const om = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'OM',
        customerCountry: 'OM',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });

      expect(saBefore.rateBps).toBe(500n);
      expect(saAfter.rateBps).toBe(1500n);
      expect(bhBefore.rateBps).toBe(500n);
      expect(bhAfter.rateBps).toBe(1000n);
      expect(om.rateBps).toBe(500n);
      expect(om.verified).toBe(false);
    });
  });

  describe('currency independence invariant (#1288)', () => {
    it('never derives tax jurisdiction or rate from invoiceCurrency', async () => {
      const service = new TaxTreatmentMatrixService();

      const deInUsd = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        invoiceCurrency: 'USD',
        customerCountry: 'DE',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });
      const myInEur = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        invoiceCurrency: 'EUR',
        customerCountry: 'MY',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });

      expect(deInUsd.sellerJurisdiction).toBe('DE');
      expect(deInUsd.regime).toBe('DOMESTIC_B2B');
      expect(deInUsd.rateBps).toBe(1900n);
      expect(deInUsd.auditTags).toContain('CURRENCY_INDEPENDENT_JURISDICTION');
      expect(deInUsd.auditTags).toContain('JURISDICTION_FROM_PACK');

      expect(myInEur.sellerJurisdiction).toBe('MY');
      expect(myInEur.regime).toBe('MY_SERVICE_TAX_B2B');
      expect(myInEur.rateBps).toBe(800n);
      expect(myInEur.myServiceTaxApplicable).toBe(true);
    });
  });

  describe('EU B2B VIES verification, caching, invalid & outage fallback', () => {
    it('grants reverse charge for verified EU VAT ID and caches the result', async () => {
      const clock = createClock();
      const cache = new ViesVerificationCache({ nowFn: clock.nowFn });
      const verifier: jest.MockedFunction<ViesVerifierFn> = jest
        .fn()
        .mockResolvedValue({
          status: 'VERIFIED',
          consultationNumber: 'WAPI-FR-001',
        } satisfies ViesUpstreamResult);

      const service = new TaxTreatmentMatrixService(undefined, cache, verifier);

      const first = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR 12345678901',
        invoiceIssueDate: '2026-11-21',
      });
      const second = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'fr12345678901',
        invoiceIssueDate: '2026-11-21',
      });

      expect(first.regime).toBe('INTRA_EU_B2B_REVERSE_CHARGE');
      expect(first.isReverseCharge).toBe(true);
      expect(first.rateBps).toBe(0n);
      expect(first.viesStatus).toBe('VERIFIED');
      expect(first.consultationNumber).toBe('WAPI-FR-001');
      expect(first.complianceReviewRequired).toBe(false);
      expect(second.viesStatus).toBe('VERIFIED');
      expect(verifier).toHaveBeenCalledTimes(1);
    });

    it('supports non-DE seller verifying a German (DE) buyer VAT ID', async () => {
      const verifier: ViesVerifierFn = jest.fn().mockResolvedValue({
        status: 'VERIFIED',
        consultationNumber: 'WAPI-DE-999',
      });
      const service = new TaxTreatmentMatrixService(undefined, undefined, verifier);

      const res = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        customerCountry: 'DE',
        customerType: 'B2B',
        customerVatId: 'DE123456789',
        invoiceIssueDate: '2026-11-21',
      });

      expect(res.regime).toBe('INTRA_EU_B2B_REVERSE_CHARGE');
      expect(res.isReverseCharge).toBe(true);
      expect(res.myServiceTaxApplicable).toBe(false);
      expect(res.rateBps).toBe(0n);
      expect(res.consultationNumber).toBe('WAPI-DE-999');
    });

    it('falls back to standard VAT on missing, malformed, prefix-mismatched, or invalid VAT ID', async () => {
      const verifier: jest.MockedFunction<ViesVerifierFn> = jest
        .fn()
        .mockResolvedValue({
          status: 'INVALID',
          reason: 'VAT number not registered',
        });
      const service = new TaxTreatmentMatrixService(undefined, undefined, verifier);

      const missing = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: '',
        invoiceIssueDate: '2026-11-21',
      });
      const wrongPrefix = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'NL123456789B01',
        invoiceIssueDate: '2026-11-21',
      });
      const upstreamInvalid = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR99999999999',
        invoiceIssueDate: '2026-11-21',
      });

      for (const r of [missing, wrongPrefix, upstreamInvalid]) {
        expect(r.regime).toBe('INTRA_EU_B2B_UNVERIFIED_FALLBACK');
        expect(r.viesStatus).toBe('INVALID');
        expect(r.isReverseCharge).toBe(false);
        expect(r.rateBps).toBe(1900n);
        expect(r.complianceReviewRequired).toBe(true);
        expect(r.auditTags).toContain('VIES_INVALID_FALLBACK');
      }
      // Missing and wrong-prefix failed locally without hitting upstream
      expect(verifier).toHaveBeenCalledTimes(1);
    });

    it('handles VIES outage without crashing checkout and preserves stale verified provenance', async () => {
      const clock = createClock();
      const cache = new ViesVerificationCache({
        nowFn: clock.nowFn,
        verifiedTtlMs: 60_000,
        unavailableTtlMs: 30_000,
        maxStaleWindowMs: 5 * 60_000,
      });

      const verifier: jest.MockedFunction<ViesVerifierFn> = jest
        .fn()
        .mockResolvedValueOnce({
          status: 'VERIFIED',
          consultationNumber: 'WAPI-PRIOR-42',
        })
        .mockRejectedValueOnce(new Error('ETIMEDOUT contacting VIES'))
        .mockResolvedValueOnce({
          status: 'UNAVAILABLE',
          reason: 'MS_UNAVAILABLE',
        });

      const service = new TaxTreatmentMatrixService(undefined, cache, verifier);

      const initial = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR12345678901',
        invoiceIssueDate: '2026-11-21',
      });
      expect(initial.viesStatus).toBe('VERIFIED');

      // Expire fresh verified TTL, stay within stale window, then simulate outage
      clock.advance(2 * 60_000);
      const duringOutage = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR12345678901',
        invoiceIssueDate: '2026-11-21',
      });

      expect(duringOutage.viesStatus).toBe('UNAVAILABLE_FALLBACK');
      expect(duringOutage.staleWhileUnavailable).toBe(true);
      expect(duringOutage.regime).toBe('INTRA_EU_B2B_UNVERIFIED_FALLBACK');
      expect(duringOutage.isReverseCharge).toBe(false);
      expect(duringOutage.rateBps).toBe(1900n);
      expect(duringOutage.complianceReviewRequired).toBe(true);
      expect(duringOutage.consultationNumber).toBe('WAPI-PRIOR-42');
      expect(duringOutage.auditTags).toContain('VIES_UNAVAILABLE_FALLBACK');
      expect(duringOutage.auditTags).toContain('VIES_STALE_WHILE_UNAVAILABLE');
      expect(duringOutage.auditTags).toContain('VIES_PRIOR_VERIFIED_STALE');
      expect(duringOutage.mandatoryNotices.length).toBeGreaterThanOrEqual(2);

      // Advance past stale window: prior verified provenance must be dropped
      clock.advance(10 * 60_000);
      const afterStaleWindow = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR12345678901',
        invoiceIssueDate: '2026-11-21',
      });

      expect(afterStaleWindow.viesStatus).toBe('UNAVAILABLE_FALLBACK');
      expect(afterStaleWindow.consultationNumber).toBeUndefined();
      expect(afterStaleWindow.auditTags).not.toContain('VIES_PRIOR_VERIFIED_STALE');
    });
  });

  describe('TenantScope and cache isolation', () => {
    it('executes resolution inside TenantScope.run and isolates VIES cache across tenants', async () => {
      const { scope, mock, calls } = createFakeTenantScope();
      const cache = new ViesVerificationCache({
        verifiedTtlMs: 60_000,
        unavailableTtlMs: 30_000,
      });
      const verifier: jest.MockedFunction<ViesVerifierFn> = jest
        .fn()
        .mockResolvedValueOnce({
          status: 'VERIFIED',
          consultationNumber: 'TENANT-A-ONLY',
        })
        .mockResolvedValueOnce({
          status: 'UNAVAILABLE',
          reason: 'DOWN',
        });

      const service = new TaxTreatmentMatrixService(scope, cache, verifier);

      const tenantARes = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR12345678901',
        invoiceIssueDate: '2026-11-21',
      });
      const tenantBRes = await service.resolve({
        tenantId: TENANT_B,
        sellerJurisdiction: 'DE',
        customerCountry: 'FR',
        customerType: 'B2B',
        customerVatId: 'FR12345678901',
        invoiceIssueDate: '2026-11-21',
      });

      expect(mock).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([TENANT_A, TENANT_B]);
      expect(tenantARes.viesStatus).toBe('VERIFIED');
      expect(tenantARes.consultationNumber).toBe('TENANT-A-ONLY');
      expect(tenantBRes.viesStatus).toBe('UNAVAILABLE_FALLBACK');
      expect(tenantBRes.consultationNumber).toBeUndefined();
      expect(tenantBRes.auditTags).not.toContain('VIES_PRIOR_VERIFIED_STALE');
    });

    it('evicts oldest entry when bounded maxEntries capacity is reached', async () => {
      const cache = new ViesVerificationCache({ maxEntries: 2 });
      const verifier: ViesVerifierFn = async (vat) => ({
        status: 'VERIFIED',
        consultationNumber: `CN-${vat}`,
      });

      await cache.verify({
        tenantId: TENANT_A,
        vatId: 'FR11111111111',
        expectedCountry: 'FR',
        verifier,
      });
      await cache.verify({
        tenantId: TENANT_A,
        vatId: 'FR22222222222',
        expectedCountry: 'FR',
        verifier,
      });
      await cache.verify({
        tenantId: TENANT_A,
        vatId: 'FR33333333333',
        expectedCountry: 'FR',
        verifier,
      });

      expect(cache.size()).toBe(2);
      expect(cache.getFresh(TENANT_A, 'FR11111111111')).toBeUndefined();
      expect(cache.getFresh(TENANT_A, 'FR33333333333')).toBeDefined();

      cache.clearTenant(TENANT_A);
      expect(cache.size()).toBe(0);
    });
  });

  describe('exports, B2C OSS notice, and fail-closed inputs', () => {
    it('flags missing export customs proof and non-EU B2C OSS requirement', async () => {
      const service = new TaxTreatmentMatrixService();

      const expNoProof = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'US',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
        customsExportProofVerified: false,
      });
      const myEuB2c = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'MY',
        customerCountry: 'DE',
        customerType: 'B2C',
        invoiceIssueDate: '2026-11-21',
      });

      expect(expNoProof.regime).toBe('NON_EU_EXPORT_ZERO_RATED');
      expect(expNoProof.rateBps).toBe(0n);
      expect(expNoProof.complianceReviewRequired).toBe(true);
      expect(expNoProof.auditTags).toContain('MISSING_EXPORT_CUSTOMS_PROOF');

      expect(myEuB2c.complianceReviewRequired).toBe(true);
      expect(myEuB2c.mandatoryNotices[0]).toContain('non-Union OSS');
    });

    it('fails closed on missing/invalid tenantId, sellerJurisdiction, or calendar date', async () => {
      const service = new TaxTreatmentMatrixService();

      await expect(
        service.resolve({
          tenantId: 'not-a-uuid',
          sellerJurisdiction: 'DE',
          customerCountry: 'DE',
          customerType: 'B2B',
          invoiceIssueDate: '2026-11-21',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.resolve({
          tenantId: TENANT_A,
          sellerJurisdiction: '',
          customerCountry: 'DE',
          customerType: 'B2B',
          invoiceIssueDate: '2026-11-21',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.resolve({
          tenantId: TENANT_A,
          sellerJurisdiction: 'DE',
          customerCountry: 'DE',
          customerType: 'B2B',
          invoiceIssueDate: '2026-02-30',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('pure bigint minor-unit tax calculation', () => {
    it('calculates exact rounded tax for EUR (2 dec), OMR (3 dec), JPY (0 dec), and negative credit notes', async () => {
      const service = new TaxTreatmentMatrixService();

      const deTreatment = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'DE',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });
      const eur = service.calculateTaxMinor(10005n, deTreatment, 'EUR');
      // 10005 * 1900 = 19,009,500 => +5000 = 19,014,500 / 10000 = 1901n
      expect(eur.taxMinor).toBe(1901n);
      expect(eur.grossMinor).toBe(11906n);
      expect(eur.formattedNet).toBe('100.05');
      expect(eur.formattedTax).toBe('19.01');
      expect(eur.formattedGross).toBe('119.06');

      const creditNote = service.calculateTaxMinor(-10005n, deTreatment, 'EUR');
      expect(creditNote.taxMinor).toBe(-1901n);
      expect(creditNote.grossMinor).toBe(-11906n);

      const omTreatment = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'OM',
        customerCountry: 'OM',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });
      // 12345 baisa (12.345 OMR) * 5% = 617.25 -> 617 baisa
      const omr = service.calculateTaxMinor(12345n, omTreatment, 'OMR');
      expect(omr.taxMinor).toBe(617n);
      expect(omr.formattedNet).toBe('12.345');
      expect(omr.formattedTax).toBe('0.617');
      expect(omr.formattedGross).toBe('12.962');

      // Large amount exceeding Number.MAX_SAFE_INTEGER
      const hugeNet = 10_000_000_000_000_000n;
      const huge = service.calculateTaxMinor(hugeNet, deTreatment, 'EUR');
      expect(huge.taxMinor).toBe(1_900_000_000_000_000n);
      expect(huge.grossMinor).toBe(11_900_000_000_000_000n);

      // 0-decimal export
      const expTreatment = await service.resolve({
        tenantId: TENANT_A,
        sellerJurisdiction: 'DE',
        customerCountry: 'JP',
        customerType: 'B2B',
        invoiceIssueDate: '2026-11-21',
      });
      const jpy = service.calculateTaxMinor(50000n, expTreatment, 'JPY');
      expect(jpy.taxMinor).toBe(0n);
      expect(jpy.formattedNet).toBe('50000');
      expect(jpy.formattedGross).toBe('50000');
    });
  });
});
