import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
} from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { randomUUID } from 'crypto';
import type { EntityManager } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import {
  TrialAbuseGuardService,
  normalizeCorporateEmail,
  normalizeTaxIdentifier,
} from './trial-abuse-guard.service';
import { UsageMeteringModule } from './usage-metering.module';
import {
  UsageMeteringService,
  calculateOverageMinor,
  computeRollupDigest,
} from './usage-metering.service';
import {
  QuotaExceededException,
  TrialAbuseBlockedException,
  TrialAbuseStore,
  TrialPolicyRule,
  TrialRegistryRecord,
  USAGE_DIMENSIONS,
  UsageDimension,
  UsageEventRecord,
  UsageMeteringStore,
  UsageRateRule,
} from './usage-metering.types';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TEST_HMAC_SECRET = 'test-only-hmac-secret-at-least-32-chars-0123456789';

class FakeTenantScope {
  readonly calls: string[] = [];

  async run<T>(
    tenantId: string,
    fn: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      throw new Error('TenantScope needs a valid tenant id');
    }
    this.calls.push(tenantId.toLowerCase());
    const fakeManager = {
      __boundTenantId: tenantId.toLowerCase(),
    } as unknown as EntityManager;
    return fn(fakeManager);
  }
}

class InMemoryUsageStore implements UsageMeteringStore {
  readonly events: UsageEventRecord[] = [];
  readonly rulesByTenant = new Map<string, UsageRateRule[]>();
  leakForeignTenantRow = false;
  lockCalls = 0;

  private boundTenant(manager: EntityManager): string {
    return (manager as unknown as { __boundTenantId: string }).__boundTenantId;
  }

  setRules(tenantId: string, rules: UsageRateRule[]): void {
    this.rulesByTenant.set(tenantId.toLowerCase(), rules);
  }

  async acquireTenantPeriodLock(): Promise<void> {
    this.lockCalls += 1;
  }

  async findEventByIdempotencyKey(
    manager: EntityManager,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<UsageEventRecord | null> {
    const scoped = this.boundTenant(manager);
    return (
      this.events.find(
        (e) =>
          e.tenantId === scoped &&
          e.tenantId === tenantId &&
          e.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  async sumPeriodQuantity(
    manager: EntityManager,
    tenantId: string,
    periodKey: string,
    dimension: UsageDimension,
  ): Promise<bigint> {
    const scoped = this.boundTenant(manager);
    return this.events
      .filter(
        (e) =>
          e.tenantId === scoped &&
          e.tenantId === tenantId &&
          e.periodKey === periodKey &&
          e.dimension === dimension,
      )
      .reduce((acc, e) => acc + e.quantity, 0n);
  }

  async insertEvent(
    manager: EntityManager,
    event: UsageEventRecord,
  ): Promise<UsageEventRecord> {
    const scoped = this.boundTenant(manager);
    if (event.tenantId !== scoped) {
      throw new Error('Attempted write outside TenantScope');
    }
    this.events.push(event);
    return event;
  }

  async listPeriodEvents(
    manager: EntityManager,
    tenantId: string,
    periodKey: string,
    dimension?: UsageDimension,
  ): Promise<readonly UsageEventRecord[]> {
    const scoped = this.boundTenant(manager);
    if (this.leakForeignTenantRow) {
      return this.events.filter((e) => e.periodKey === periodKey);
    }
    return this.events.filter(
      (e) =>
        e.tenantId === scoped &&
        e.tenantId === tenantId &&
        e.periodKey === periodKey &&
        (!dimension || e.dimension === dimension),
    );
  }

  async listRateRulesForDimension(
    manager: EntityManager,
    tenantId: string,
    dimension: UsageDimension,
  ): Promise<readonly UsageRateRule[]> {
    const scoped = this.boundTenant(manager);
    const rules = this.rulesByTenant.get(scoped) ?? [];
    if (scoped !== tenantId) return [];
    return rules.filter((r) => r.dimension === dimension);
  }
}

class InMemoryTrialStore implements TrialAbuseStore {
  policies: TrialPolicyRule[] = [];
  readonly records: TrialRegistryRecord[] = [];

  async getActivePolicies(): Promise<readonly TrialPolicyRule[]> {
    return this.policies;
  }

  async findByDomainHash(
    domainHash: string,
  ): Promise<TrialRegistryRecord | null> {
    return this.records.find((r) => r.domainHash === domainHash) ?? null;
  }

  async findByTaxIdHash(
    taxIdHash: string,
  ): Promise<TrialRegistryRecord | null> {
    return this.records.find((r) => r.taxIdHash === taxIdHash) ?? null;
  }

  async findByTenantId(tenantId: string): Promise<TrialRegistryRecord | null> {
    return this.records.find((r) => r.tenantId === tenantId) ?? null;
  }

  async saveTrialRecord(
    record: TrialRegistryRecord,
  ): Promise<TrialRegistryRecord> {
    this.records.push(record);
    return record;
  }
}

function makeRule(overrides: Partial<UsageRateRule> = {}): UsageRateRule {
  return {
    id: overrides.id ?? randomUUID(),
    dimension: overrides.dimension ?? 'EINVOICE_SUBMISSIONS',
    effectiveFrom: overrides.effectiveFrom ?? new Date('2026-01-01T00:00:00.000Z'),
    effectiveTo: overrides.effectiveTo ?? null,
    includedUnits: overrides.includedUnits ?? 100n,
    hardCapUnits: overrides.hardCapUnits ?? 100n,
    softWarnPercent: overrides.softWarnPercent ?? 80,
    allowOverage: overrides.allowOverage ?? false,
    billingBlockSize: overrides.billingBlockSize ?? 1n,
    overageUnitFeeMinor: overrides.overageUnitFeeMinor ?? 0n,
    currency: overrides.currency ?? 'EUR',
    sourceRef: overrides.sourceRef ?? 'docs/strategy/research/R31_DIGEST.md',
  };
}

function makePolicy(overrides: Partial<TrialPolicyRule> = {}): TrialPolicyRule {
  return {
    id: overrides.id ?? 'trial-policy-2026',
    effectiveFrom: overrides.effectiveFrom ?? new Date('2026-01-01T00:00:00.000Z'),
    effectiveTo: overrides.effectiveTo ?? null,
    freeTokenHardCap: overrides.freeTokenHardCap ?? 10_000n,
    requireCardOrVerifiedEntityForHighCost:
      overrides.requireCardOrVerifiedEntityForHighCost ?? true,
    highCostDimensions: overrides.highCostDimensions ?? [
      'AI_PRIVATE_ZDR_TOKENS',
      'EINVOICE_SUBMISSIONS',
      'OCR_PAGES',
      'VOICE_SECONDS',
    ],
    disposableDomains: overrides.disposableDomains ?? ['disposable.example'],
    rejectConsumerEmailDomains: overrides.rejectConsumerEmailDomains ?? false,
    consumerEmailDomains: overrides.consumerEmailDomains ?? ['gmail.com'],
    sourceRef: overrides.sourceRef ?? 'docs/strategy/research/R31_DIGEST.md',
  };
}

describe('UsageMeteringService', () => {
  let scope: FakeTenantScope;
  let store: InMemoryUsageStore;
  let service: UsageMeteringService;

  beforeEach(() => {
    scope = new FakeTenantScope();
    store = new InMemoryUsageStore();
    service = new UsageMeteringService(scope as unknown as TenantScope, store);
  });

  it('triggers 80% soft warning and blocks the 101st call with QuotaExceededException (HTTP 429)', async () => {
    store.setRules(TENANT_A, [
      makeRule({
        dimension: 'EINVOICE_SUBMISSIONS',
        includedUnits: 100n,
        hardCapUnits: 100n,
        softWarnPercent: 80,
        allowOverage: false,
      }),
    ]);

    const occurredAt = new Date('2026-06-15T10:00:00.000Z');
    let warnedAt = -1;
    let firstUnwarned = -1;

    for (let i = 1; i <= 100; i += 1) {
      const res = await service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'EINVOICE_SUBMISSIONS',
        quantity: 1n,
        occurredAt,
        idempotencyKey: `inv-${i}`,
        sourceService: 'invoicing',
      });
      if (i === 79) {
        firstUnwarned = res.alerts.length;
      }
      if (i === 80 && res.alerts.some((a) => a.level === 'SOFT_WARN')) {
        warnedAt = i;
      }
      expect(res.periodUsedUnits).toBe(BigInt(i));
    }

    expect(firstUnwarned).toBe(0);
    expect(warnedAt).toBe(80);
    expect(store.lockCalls).toBe(100);

    try {
      await service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'EINVOICE_SUBMISSIONS',
        quantity: 1n,
        occurredAt,
        idempotencyKey: 'inv-101',
        sourceService: 'invoicing',
      });
      fail('Expected QuotaExceededException on 101st call');
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaExceededException);
      const quotaErr = err as QuotaExceededException;
      expect(quotaErr.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(quotaErr.usedUnits).toBe(100n);
      expect(quotaErr.capUnits).toBe(100n);
    }
  });

  it('fails closed when hardCapUnits is 0n or no effective rule exists', async () => {
    store.setRules(TENANT_A, [
      makeRule({
        dimension: 'OCR_PAGES',
        includedUnits: 0n,
        hardCapUnits: 0n,
      }),
    ]);

    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'OCR_PAGES',
        quantity: 1n,
        idempotencyKey: 'ocr-1',
        sourceService: 'invoice_capture',
      }),
    ).rejects.toThrow(QuotaExceededException);

    // No rule configured for VOICE_SECONDS
    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'VOICE_SECONDS',
        quantity: 10n,
        idempotencyKey: 'voice-1',
        sourceService: 'assistant',
      }),
    ).rejects.toThrow(QuotaExceededException);
  });

  it('fails closed on invalid tenantId without touching TenantScope or store', async () => {
    await expect(
      service.recordEvent({
        tenantId: '',
        dimension: 'AI_FREE_TOKENS',
        quantity: 5n,
        idempotencyKey: 'k1',
        sourceService: 'smartjudge',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.computeMonthlyRollup('not-a-uuid', '2026-06'),
    ).rejects.toThrow(BadRequestException);

    expect(scope.calls).toHaveLength(0);
  });

  it('enforces idempotent replay and returns HTTP 409 on altered payload with same key', async () => {
    store.setRules(TENANT_A, [
      makeRule({
        dimension: 'AI_FREE_TOKENS',
        includedUnits: 1_000n,
        hardCapUnits: 1_000n,
      }),
    ]);

    const occurredAt = new Date('2026-06-15T12:00:00.000Z');
    const first = await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'AI_FREE_TOKENS',
      quantity: 250n,
      occurredAt,
      idempotencyKey: 'req-abc',
      sourceService: 'smartjudge',
      correlationId: 'corr-1',
    });
    expect(first.idempotentReplay).toBe(false);
    expect(first.periodUsedUnits).toBe(250n);

    // Exact replay: no double counting
    const replay = await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'AI_FREE_TOKENS',
      quantity: 250n,
      occurredAt,
      idempotencyKey: 'req-abc',
      sourceService: 'smartjudge',
      correlationId: 'corr-1',
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.event.id).toBe(first.event.id);
    expect(replay.periodUsedUnits).toBe(250n);

    // Altered quantity with same key: HTTP 409
    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'AI_FREE_TOKENS',
        quantity: 300n,
        occurredAt,
        idempotencyKey: 'req-abc',
        sourceService: 'smartjudge',
        correlationId: 'corr-1',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('isolates usage caps and monthly rollups across tenants inside TenantScope', async () => {
    const rule = makeRule({
      dimension: 'OCR_PAGES',
      includedUnits: 5n,
      hardCapUnits: 5n,
    });
    store.setRules(TENANT_A, [rule]);
    store.setRules(TENANT_B, [rule]);

    const occurredAt = new Date('2026-07-01T09:00:00.000Z');
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'OCR_PAGES',
      quantity: 5n,
      occurredAt,
      idempotencyKey: 'shared-key',
      sourceService: 'capture',
    });

    // Tenant A is blocked
    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'OCR_PAGES',
        quantity: 1n,
        occurredAt,
        idempotencyKey: 'a-over',
        sourceService: 'capture',
      }),
    ).rejects.toThrow(QuotaExceededException);

    // Tenant B is completely unaffected even reusing the same idempotencyKey
    const tenantBResult = await service.recordEvent({
      tenantId: TENANT_B,
      dimension: 'OCR_PAGES',
      quantity: 2n,
      occurredAt,
      idempotencyKey: 'shared-key',
      sourceService: 'capture',
    });
    expect(tenantBResult.periodUsedUnits).toBe(2n);

    const rollupA = await service.computeMonthlyRollup(TENANT_A, '2026-07');
    const rollupB = await service.computeMonthlyRollup(TENANT_B, '2026-07');
    expect(rollupA.dimensions[0].totalQuantity).toBe(5n);
    expect(rollupB.dimensions[0].totalQuantity).toBe(2n);
    expect(scope.calls.every((id) => id === TENANT_A || id === TENANT_B)).toBe(
      true,
    );

    // Defense-in-depth: if store leaks a cross-tenant row, rollup aborts
    store.leakForeignTenantRow = true;
    await expect(
      service.computeMonthlyRollup(TENANT_A, '2026-07'),
    ).rejects.toThrow(ConflictException);
  });

  it('computes pure bigint overage math across 0-, 2-, and 3-decimal currencies with zero float drift', () => {
    // Ceiling block rounding: 1001 overage units at 1000-unit blocks = 2 blocks
    const eur = calculateOverageMinor({
      usedUnits: 11_001n,
      includedUnits: 10_000n,
      billingBlockSize: 1_000n,
      overageUnitFeeMinor: 150n, // EUR 1.50 per 1,000 units
    });
    expect(eur).toEqual({ overageUnits: 1_001n, overageFeeMinor: 300n });

    // Large bigint above Number.MAX_SAFE_INTEGER (2^53)
    const hugeBase = 9_007_199_254_740_993n;
    const huge = calculateOverageMinor({
      usedUnits: hugeBase + 3n,
      includedUnits: hugeBase,
      billingBlockSize: 1n,
      overageUnitFeeMinor: 1_235n, // OMR 1.235 (baisa)
    });
    expect(huge.overageUnits).toBe(3n);
    expect(huge.overageFeeMinor).toBe(3_705n);
  });

  it('computes exact monthly rollup matching raw events across all 5 dimensions with effective-dated rates', async () => {
    const rules: UsageRateRule[] = USAGE_DIMENSIONS.map((dim, idx) =>
      makeRule({
        id: `rule-${dim}`,
        dimension: dim,
        includedUnits: 100n,
        hardCapUnits: 500n,
        allowOverage: true,
        billingBlockSize: dim === 'AI_FREE_TOKENS' ? 1_000n : 10n,
        overageUnitFeeMinor: BigInt((idx + 1) * 25),
        currency: dim === 'VOICE_SECONDS' ? 'OMR' : 'EUR',
      }),
    );
    store.setRules(TENANT_A, rules);

    const occurredAt = new Date('2026-08-10T10:00:00.000Z');
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'AI_FREE_TOKENS',
      quantity: 120n,
      occurredAt,
      idempotencyKey: 'dim-1',
      sourceService: 'ai',
    });
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'AI_PRIVATE_ZDR_TOKENS',
      quantity: 111n,
      occurredAt,
      idempotencyKey: 'dim-2',
      sourceService: 'ai',
    });
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'EINVOICE_SUBMISSIONS',
      quantity: 50n,
      occurredAt,
      idempotencyKey: 'dim-3',
      sourceService: 'invoicing',
    });
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'OCR_PAGES',
      quantity: 100n,
      occurredAt,
      idempotencyKey: 'dim-4',
      sourceService: 'capture',
    });
    await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'VOICE_SECONDS',
      quantity: 125n,
      occurredAt,
      idempotencyKey: 'dim-5',
      sourceService: 'voice',
    });

    const rollup = await service.computeMonthlyRollup(TENANT_A, '2026-08');
    expect(rollup.totalEventCount).toBe(5);
    expect(rollup.dimensions).toHaveLength(5);
    expect(rollup.digestSha256).toBe(computeRollupDigest(store.events));

    const aiFree = rollup.dimensions.find((d) => d.dimension === 'AI_FREE_TOKENS')!;
    expect(aiFree.overageUnits).toBe(20n);
    expect(aiFree.overageFeeMinor).toBe(25n);
    expect(aiFree.overageFeeFormatted).toBe('0.25');

    const aiZdr = rollup.dimensions.find(
      (d) => d.dimension === 'AI_PRIVATE_ZDR_TOKENS',
    )!;
    expect(aiZdr.overageUnits).toBe(11n);
    expect(aiZdr.overageFeeMinor).toBe(100n); // ceil(11/10) * 50n
    expect(aiZdr.overageFeeFormatted).toBe('1.00');

    const voice = rollup.dimensions.find((d) => d.dimension === 'VOICE_SECONDS')!;
    expect(voice.overageUnits).toBe(25n);
    expect(voice.overageFeeMinor).toBe(375n); // ceil(25/10) * 125n
    expect(voice.overageFeeFormatted).toBe('0.375');
    expect(voice.currency).toBe('OMR');

    expect(rollup.overageTotalsByCurrencyMinor.EUR).toBe(125n);
    expect(rollup.overageTotalsByCurrencyMinor.OMR).toBe(375n);
  });

  it('selects effective-dated rate rules by occurredAt and rejects ambiguous overlaps', async () => {
    store.setRules(TENANT_A, [
      makeRule({
        id: 'h1-2026',
        dimension: 'EINVOICE_SUBMISSIONS',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: new Date('2026-06-30T23:59:59.999Z'),
        includedUnits: 10n,
        hardCapUnits: 10n,
      }),
      makeRule({
        id: 'h2-2026',
        dimension: 'EINVOICE_SUBMISSIONS',
        effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
        effectiveTo: null,
        includedUnits: 200n,
        hardCapUnits: 200n,
      }),
    ]);

    const h1 = await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'EINVOICE_SUBMISSIONS',
      quantity: 5n,
      occurredAt: new Date('2026-06-15T00:00:00.000Z'),
      idempotencyKey: 'h1-ev',
      sourceService: 'invoicing',
    });
    expect(h1.hardCapUnits).toBe(10n);

    const h2 = await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'EINVOICE_SUBMISSIONS',
      quantity: 150n,
      occurredAt: new Date('2026-07-15T00:00:00.000Z'),
      idempotencyKey: 'h2-ev',
      sourceService: 'invoicing',
    });
    expect(h2.hardCapUnits).toBe(200n);

    // Overlapping rules fail closed with 409
    store.setRules(TENANT_A, [
      makeRule({ id: 'ov-1', dimension: 'OCR_PAGES' }),
      makeRule({ id: 'ov-2', dimension: 'OCR_PAGES' }),
    ]);
    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'OCR_PAGES',
        quantity: 1n,
        idempotencyKey: 'ov-ev',
        sourceService: 'capture',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects non-positive quantities and invalid period keys', async () => {
    store.setRules(TENANT_A, [makeRule({ dimension: 'OCR_PAGES' })]);

    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'OCR_PAGES',
        quantity: 0n,
        idempotencyKey: 'zero',
        sourceService: 'capture',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.recordEvent({
        tenantId: TENANT_A,
        dimension: 'OCR_PAGES',
        quantity: -3n,
        idempotencyKey: 'neg',
        sourceService: 'capture',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.computeMonthlyRollup(TENANT_A, '2026-13'),
    ).rejects.toThrow(BadRequestException);
  });

  it('emits OVERAGE_STARTED alert when crossing includedUnits with allowOverage enabled', async () => {
    store.setRules(TENANT_A, [
      makeRule({
        dimension: 'AI_PRIVATE_ZDR_TOKENS',
        includedUnits: 100n,
        hardCapUnits: 200n,
        softWarnPercent: 80,
        allowOverage: true,
        billingBlockSize: 10n,
        overageUnitFeeMinor: 50n,
        currency: 'USD',
      }),
    ]);

    const res = await service.recordEvent({
      tenantId: TENANT_A,
      dimension: 'AI_PRIVATE_ZDR_TOKENS',
      quantity: 115n,
      idempotencyKey: 'zdr-1',
      sourceService: 'smartjudge',
    });
    expect(res.overageUnits).toBe(15n);
    expect(res.overageFeeMinor).toBe(100n);
    expect(res.overageFeeFormatted).toBe('1.00');
    expect(res.alerts.map((a) => a.level)).toContain('OVERAGE_STARTED');
  });
});

describe('TrialAbuseGuardService', () => {
  let store: InMemoryTrialStore;
  let guard: TrialAbuseGuardService;

  beforeEach(() => {
    store = new InMemoryTrialStore();
    store.policies = [makePolicy()];
    guard = new TrialAbuseGuardService(store, { hmacSecret: TEST_HMAC_SECRET });
  });

  it('normalizes plus-addressing, casing, and Gmail dot aliases', () => {
    const a = normalizeCorporateEmail('  Alice+Promo2026@Acme-Law.COM  ');
    const b = normalizeCorporateEmail('alice@acme-law.com');
    expect(a.canonicalEmail).toBe('alice@acme-law.com');
    expect(a.domain).toBe('acme-law.com');
    expect(a).toEqual(b);

    const g1 = normalizeCorporateEmail('J.Doe+trial@googlemail.com');
    const g2 = normalizeCorporateEmail('jdoe@gmail.com');
    expect(g1).toEqual(g2);
  });

  it('blocks disposable email domains (and subdomains) and optional consumer domains', async () => {
    await expect(
      guard.registerTrial({
        tenantId: TENANT_A,
        email: 'user@mailinator.com',
        hasCardOnFile: true,
        isEntityVerified: true,
      }),
    ).rejects.toThrow(TrialAbuseBlockedException);

    await expect(
      guard.registerTrial({
        tenantId: TENANT_A,
        email: 'user@sub.disposable.example',
        hasCardOnFile: true,
        isEntityVerified: true,
      }),
    ).rejects.toThrow(TrialAbuseBlockedException);

    store.policies = [makePolicy({ rejectConsumerEmailDomains: true })];
    await expect(
      guard.registerTrial({
        tenantId: TENANT_A,
        email: 'owner@googlemail.com',
        hasCardOnFile: true,
        isEntityVerified: true,
      }),
    ).rejects.toThrow(TrialAbuseBlockedException);
  });

  it('refuses a second trial with the same corporate domain and stores only HMAC digests', async () => {
    const first = await guard.registerTrial({
      tenantId: TENANT_A,
      email: 'alice+one@acme-legal.test',
      taxId: 'DE 123-456.789',
      hasCardOnFile: false,
      isEntityVerified: false,
    });
    expect(first.allowed).toBe(true);
    expect(first.freeTokenHardCap).toBe(10_000n);

    // Zero raw PII in global lookup record
    const serialized = JSON.stringify(store.records[0]);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('acme-legal.test');
    expect(serialized).not.toContain('123456789');
    expect(store.records[0].domainHash).toMatch(/^[0-9a-f]{64}$/);
    expect(store.records[0].taxIdHash).toMatch(/^[0-9a-f]{64}$/);

    // Second trial with same corporate domain (different user + plus alias) refused with 409
    try {
      await guard.registerTrial({
        tenantId: TENANT_B,
        email: 'bob+second@acme-legal.test',
        taxId: 'DE 999-999-999',
        hasCardOnFile: true,
        isEntityVerified: true,
      });
      fail('Expected DUPLICATE_TRIAL_DOMAIN');
    } catch (err) {
      expect(err).toBeInstanceOf(TrialAbuseBlockedException);
      const blocked = err as TrialAbuseBlockedException;
      expect(blocked.code).toBe('DUPLICATE_TRIAL_DOMAIN');
      expect(blocked.getStatus()).toBe(HttpStatus.CONFLICT);
    }
  });

  it('refuses a second trial with the same normalized tax ID across different domains', async () => {
    expect(normalizeTaxIdentifier(' de 123-456.789/0 ')).toBe('DE1234567890');

    await guard.registerTrial({
      tenantId: TENANT_A,
      email: 'founder@alpha-firm.test',
      taxId: 'DE 123-456.789',
      hasCardOnFile: true,
      isEntityVerified: true,
    });

    try {
      await guard.registerTrial({
        tenantId: TENANT_B,
        email: 'founder@beta-subsidiary.test',
        taxId: 'de123456789',
        hasCardOnFile: true,
        isEntityVerified: true,
      });
      fail('Expected DUPLICATE_TRIAL_TAX_ID');
    } catch (err) {
      expect(err).toBeInstanceOf(TrialAbuseBlockedException);
      expect((err as TrialAbuseBlockedException).code).toBe(
        'DUPLICATE_TRIAL_TAX_ID',
      );
    }
  });

  it('fails closed when server HMAC secret is missing or too short', async () => {
    const misconfigured = new TrialAbuseGuardService(store, { hmacSecret: 'short' });
    await expect(
      misconfigured.registerTrial({
        tenantId: TENANT_A,
        email: 'a@valid-corp.test',
        hasCardOnFile: true,
        isEntityVerified: true,
      }),
    ).rejects.toThrow(/HMAC secret/);
  });

  it('enforces free-token hard ceiling and card-on-file / verified-entity gate for high-cost operations', async () => {
    await guard.registerTrial({
      tenantId: TENANT_A,
      email: 'trial@unverified-firm.test',
      hasCardOnFile: false,
      isEntityVerified: false,
    });

    // Allowed within free-token ceiling
    await expect(
      guard.assertOperationAllowed({
        tenantId: TENANT_A,
        dimension: 'AI_FREE_TOKENS',
        currentPeriodUsedUnits: 9_000n,
        requestedQuantity: 1_000n,
      }),
    ).resolves.toBeUndefined();

    // Blocked past free-token ceiling
    await expect(
      guard.assertOperationAllowed({
        tenantId: TENANT_A,
        dimension: 'AI_FREE_TOKENS',
        currentPeriodUsedUnits: 9_500n,
        requestedQuantity: 1_000n,
      }),
    ).rejects.toThrow(QuotaExceededException);

    // High-cost operations blocked without card or entity verification
    await expect(
      guard.assertOperationAllowed({
        tenantId: TENANT_A,
        dimension: 'AI_PRIVATE_ZDR_TOKENS',
        currentPeriodUsedUnits: 0n,
        requestedQuantity: 100n,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Verified entity bypasses card-on-file gate
    await guard.registerTrial({
      tenantId: TENANT_B,
      email: 'owner@verified-firm.test',
      hasCardOnFile: false,
      isEntityVerified: true,
    });
    await expect(
      guard.assertOperationAllowed({
        tenantId: TENANT_B,
        dimension: 'EINVOICE_SUBMISSIONS',
        currentPeriodUsedUnits: 0n,
        requestedQuantity: 1n,
      }),
    ).resolves.toBeUndefined();

    // Unknown tenant fails closed
    await expect(
      guard.assertOperationAllowed({
        tenantId: '33333333-3333-4333-8333-333333333333',
        dimension: 'AI_FREE_TOKENS',
        currentPeriodUsedUnits: 0n,
        requestedQuantity: 1n,
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});

describe('UsageMeteringModule wiring', () => {
  it('provides TenantScope directly (Lesson 15)', () => {
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      UsageMeteringModule,
    ) as unknown[];
    expect(providers).toContain(TenantScope);
  });
});
