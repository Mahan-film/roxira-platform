import {
  ALL_EU_MEMBER_STATES,
  ViesCacheConfig,
  ViesCacheRecord,
  ViesUpstreamResult,
  ViesVerifierFn,
  assertValidCountryCode,
  assertValidTenantId,
  normalizeVatId,
} from './tax-treatment-matrix.types';
import { validateViesEuVatNumber } from '../../country_packs/de/de-vat';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_VERIFIED_TTL_MS = 24 * HOUR_MS;
const DEFAULT_INVALID_TTL_MS = HOUR_MS;
const DEFAULT_UNAVAILABLE_TTL_MS = 5 * MINUTE_MS;
const DEFAULT_MAX_STALE_WINDOW_MS = 7 * DAY_MS;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Bounded, tenant-isolated TTL cache for EU VIES VAT-ID verification.
 *
 * Guarantees:
 * - Every lookup/write requires a valid tenant UUID and keys by `${tenantId}::${normalizedVatId}`.
 * - Tenant A's cached verification can never leak to Tenant B.
 * - On upstream VIES outage, returns `UNAVAILABLE_FALLBACK` with deterministic stale-while-unavailable
 *   metadata while preserving prior verified provenance so checkout never crashes.
 */
export class ViesVerificationCache {
  private readonly entries = new Map<string, ViesCacheRecord>();
  private readonly verifiedTtlMs: number;
  private readonly invalidTtlMs: number;
  private readonly unavailableTtlMs: number;
  private readonly maxStaleWindowMs: number;
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(config: ViesCacheConfig = {}) {
    this.verifiedTtlMs = config.verifiedTtlMs ?? DEFAULT_VERIFIED_TTL_MS;
    this.invalidTtlMs = config.invalidTtlMs ?? DEFAULT_INVALID_TTL_MS;
    this.unavailableTtlMs = config.unavailableTtlMs ?? DEFAULT_UNAVAILABLE_TTL_MS;
    this.maxStaleWindowMs = config.maxStaleWindowMs ?? DEFAULT_MAX_STALE_WINDOW_MS;
    this.maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  private buildKey(tenantId: string, normalizedVatId: string): string {
    return `${tenantId}::${normalizedVatId}`;
  }

  private setBounded(key: string, record: ViesCacheRecord): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, record);
  }

  /**
   * Returns a cached record for `(tenantId, vatId)` if present and not expired.
   * Expired entries are left unreturned so callers re-validate (while remaining available
   * internally as stale provenance during an upstream outage).
   */
  getFresh(tenantId: string, vatId: string): ViesCacheRecord | undefined {
    const validTenant = assertValidTenantId(tenantId);
    const normalized = normalizeVatId(vatId);
    if (!normalized) {
      return undefined;
    }
    const key = this.buildKey(validTenant, normalized);
    const existing = this.entries.get(key);
    if (!existing) {
      return undefined;
    }
    if (this.nowFn() >= existing.expiresAtMs) {
      return undefined;
    }
    return existing;
  }

  /**
   * Validates an EU VAT ID using structural check + tenant-isolated TTL cache + upstream verifier.
   * Never throws on upstream VIES errors/timeouts; returns `UNAVAILABLE_FALLBACK` instead.
   */
  async verify(params: {
    tenantId: string;
    vatId: string | null | undefined;
    expectedCountry: string;
    verifier: ViesVerifierFn;
  }): Promise<ViesCacheRecord> {
    const validTenant = assertValidTenantId(params.tenantId);
    const expectedCountry = assertValidCountryCode(
      params.expectedCountry,
      'expectedCountry',
    );
    const normalized = normalizeVatId(params.vatId);
    const now = this.nowFn();

    if (!normalized) {
      return {
        tenantId: validTenant,
        normalizedVatId: '',
        memberState: expectedCountry,
        status: 'INVALID',
        checkedAtMs: now,
        expiresAtMs: now + this.invalidTtlMs,
        staleWhileUnavailable: false,
        errorReason: 'Customer EU VAT ID is missing.',
      };
    }

    const prefix = normalized.slice(0, 2);
    if (prefix !== expectedCountry || !ALL_EU_MEMBER_STATES.has(expectedCountry)) {
      const record: ViesCacheRecord = {
        tenantId: validTenant,
        normalizedVatId: normalized,
        memberState: prefix,
        status: 'INVALID',
        checkedAtMs: now,
        expiresAtMs: now + this.invalidTtlMs,
        staleWhileUnavailable: false,
        errorReason: `VAT ID prefix "${prefix}" does not match EU member state "${expectedCountry}".`,
      };
      this.setBounded(this.buildKey(validTenant, normalized), record);
      return record;
    }

    // Structural check reuses country_packs/de/de-vat for non-DE member states.
    // For DE buyers (when a non-DE seller invoices a DE business), validate DE format directly.
    if (expectedCountry === 'DE') {
      if (!/^DE\d{9}$/.test(normalized)) {
        const record: ViesCacheRecord = {
          tenantId: validTenant,
          normalizedVatId: normalized,
          memberState: 'DE',
          status: 'INVALID',
          checkedAtMs: now,
          expiresAtMs: now + this.invalidTtlMs,
          staleWhileUnavailable: false,
          errorReason: `VAT number ${normalized} does not conform to member state DE official structure.`,
        };
        this.setBounded(this.buildKey(validTenant, normalized), record);
        return record;
      }
    } else {
      const structural = validateViesEuVatNumber(normalized, expectedCountry);
      if (!structural.valid) {
        const record: ViesCacheRecord = {
          tenantId: validTenant,
          normalizedVatId: normalized,
          memberState: structural.memberState || expectedCountry,
          status: 'INVALID',
          checkedAtMs: now,
          expiresAtMs: now + this.invalidTtlMs,
          staleWhileUnavailable: false,
          errorReason: structural.error,
        };
        this.setBounded(this.buildKey(validTenant, normalized), record);
        return record;
      }
    }

    const key = this.buildKey(validTenant, normalized);
    const existing = this.entries.get(key);
    if (existing && now < existing.expiresAtMs) {
      return existing;
    }

    let upstream: ViesUpstreamResult;
    try {
      upstream = await params.verifier(normalized, expectedCountry);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      upstream = { status: 'UNAVAILABLE', reason: message };
    }

    if (upstream.status === 'VERIFIED') {
      const record: ViesCacheRecord = {
        tenantId: validTenant,
        normalizedVatId: normalized,
        memberState: expectedCountry,
        status: 'VERIFIED',
        checkedAtMs: now,
        expiresAtMs: now + this.verifiedTtlMs,
        staleWhileUnavailable: false,
        consultationNumber: upstream.consultationNumber,
      };
      this.setBounded(key, record);
      return record;
    }

    if (upstream.status === 'INVALID') {
      const record: ViesCacheRecord = {
        tenantId: validTenant,
        normalizedVatId: normalized,
        memberState: expectedCountry,
        status: 'INVALID',
        checkedAtMs: now,
        expiresAtMs: now + this.invalidTtlMs,
        staleWhileUnavailable: false,
        errorReason: upstream.reason,
      };
      this.setBounded(key, record);
      return record;
    }

    // Upstream unavailable: preserve prior verified provenance if still inside stale window.
    const priorVerifiedAtMs =
      existing?.status === 'VERIFIED'
        ? existing.checkedAtMs
        : existing?.previousVerifiedAtMs;
    const priorConsultationNumber =
      existing?.status === 'VERIFIED'
        ? existing.consultationNumber
        : existing?.previousConsultationNumber;
    const withinStaleWindow =
      priorVerifiedAtMs !== undefined &&
      now - priorVerifiedAtMs <= this.maxStaleWindowMs;

    const fallbackRecord: ViesCacheRecord = {
      tenantId: validTenant,
      normalizedVatId: normalized,
      memberState: expectedCountry,
      status: 'UNAVAILABLE_FALLBACK',
      checkedAtMs: now,
      expiresAtMs: now + this.unavailableTtlMs,
      staleWhileUnavailable: true,
      errorReason: upstream.reason,
      previousVerifiedAtMs: withinStaleWindow ? priorVerifiedAtMs : undefined,
      previousConsultationNumber: withinStaleWindow
        ? priorConsultationNumber
        : undefined,
    };
    this.setBounded(key, fallbackRecord);
    return fallbackRecord;
  }

  /** Seed a record directly (e.g. from persisted snapshot or test fixture). */
  seed(record: ViesCacheRecord): void {
    const validTenant = assertValidTenantId(record.tenantId);
    const normalized = normalizeVatId(record.normalizedVatId);
    this.setBounded(this.buildKey(validTenant, normalized), {
      ...record,
      tenantId: validTenant,
      normalizedVatId: normalized,
    });
  }

  clearTenant(tenantId: string): void {
    const validTenant = assertValidTenantId(tenantId);
    const prefix = `${validTenant}::`;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  size(): number {
    return this.entries.size;
  }
}
