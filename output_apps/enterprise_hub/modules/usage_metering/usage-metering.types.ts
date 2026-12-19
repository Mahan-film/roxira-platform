import { HttpException, HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export const USAGE_DIMENSIONS = [
  'AI_FREE_TOKENS',
  'AI_PRIVATE_ZDR_TOKENS',
  'EINVOICE_SUBMISSIONS',
  'OCR_PAGES',
  'VOICE_SECONDS',
] as const;

export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

export type UsageAlertLevel = 'SOFT_WARN' | 'HARD_CAP_BLOCKED' | 'OVERAGE_STARTED';

export const HIGH_COST_TRIAL_DIMENSIONS: ReadonlySet<UsageDimension> = new Set([
  'AI_PRIVATE_ZDR_TOKENS',
  'EINVOICE_SUBMISSIONS',
  'OCR_PAGES',
  'VOICE_SECONDS',
]);

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PERIOD_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Injection token for the tenant-scoped persistence adapter. */
export const USAGE_METERING_STORE = Symbol('USAGE_METERING_STORE');

/** Injection token for the trial-abuse HMAC/hash persistence adapter. */
export const TRIAL_ABUSE_STORE = Symbol('TRIAL_ABUSE_STORE');

/** Injection token for runtime trial-abuse configuration (server salt / HMAC secret). */
export const TRIAL_ABUSE_CONFIG = Symbol('TRIAL_ABUSE_CONFIG');

/**
 * Effective-dated metering policy and overage pricing for one usage dimension.
 * Zero prices or rates are hardcoded in code; all values come from effective-dated config.
 * All money values are pure bigint minor units of `currency` (ISO 4217).
 */
export interface UsageRateRule {
  readonly id: string;
  readonly dimension: UsageDimension;
  /** ISO-8601 timestamp or YYYY-MM-DD (inclusive). */
  readonly effectiveFrom: Date;
  /** ISO-8601 timestamp or YYYY-MM-DD (inclusive), or null if open-ended. */
  readonly effectiveTo: Date | null;
  /** Base units included before overage applies. */
  readonly includedUnits: bigint;
  /** Hard ceiling where calls are blocked with QuotaExceededException. */
  readonly hardCapUnits: bigint;
  /** Soft-warning threshold percentage as integer 1..100 (e.g. 80 for 80%). */
  readonly softWarnPercent: number;
  /** Whether usage above includedUnits is permitted up to hardCapUnits with overage billing. */
  readonly allowOverage: boolean;
  /** Unit billing block size (e.g. 1000n for per-1,000-token pricing, 1n for per-call). */
  readonly billingBlockSize: bigint;
  /** Price per billing block in bigint minor units of `currency`. */
  readonly overageUnitFeeMinor: bigint;
  /** ISO 4217 currency code (e.g. EUR, USD, MYR, OMR). */
  readonly currency: string;
  /** Primary source URL or internal approval reference for this effective-dated config row. */
  readonly sourceRef: string;
}

export interface UsageEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly dimension: UsageDimension;
  readonly quantity: bigint;
  /** YYYY-MM UTC billing period derived from `occurredAt`. */
  readonly periodKey: string;
  readonly occurredAt: Date;
  readonly idempotencyKey: string;
  /** SHA-256 hex fingerprint of canonical request payload (Lesson 18). */
  readonly requestFingerprint: string;
  readonly sourceService: string;
  readonly correlationId: string | null;
  readonly createdAt: Date;
}

export interface RecordUsageEventInput {
  readonly tenantId: string;
  readonly dimension: UsageDimension;
  readonly quantity: bigint;
  readonly occurredAt?: Date;
  readonly idempotencyKey: string;
  readonly sourceService: string;
  readonly correlationId?: string | null;
}

export interface UsageAlert {
  readonly level: UsageAlertLevel;
  readonly dimension: UsageDimension;
  readonly periodKey: string;
  readonly usedUnits: bigint;
  readonly capUnits: bigint;
  readonly thresholdPercent: number;
}

export interface RecordUsageEventResult {
  readonly event: UsageEventRecord;
  readonly idempotentReplay: boolean;
  readonly periodUsedUnits: bigint;
  readonly includedUnits: bigint;
  readonly hardCapUnits: bigint;
  readonly overageUnits: bigint;
  readonly overageFeeMinor: bigint;
  readonly overageFeeFormatted: string;
  readonly currency: string;
  readonly alerts: readonly UsageAlert[];
}

export interface MonthlyDimensionRollup {
  readonly tenantId: string;
  readonly periodKey: string;
  readonly dimension: UsageDimension;
  readonly eventCount: number;
  readonly totalQuantity: bigint;
  readonly includedUnits: bigint;
  readonly hardCapUnits: bigint;
  readonly overageUnits: bigint;
  readonly overageFeeMinor: bigint;
  readonly overageFeeFormatted: string;
  readonly currency: string;
  readonly softWarnTriggered: boolean;
  readonly hardCapReached: boolean;
  readonly digestSha256: string;
}

export interface MonthlyUsageRollup {
  readonly tenantId: string;
  readonly periodKey: string;
  readonly dimensions: readonly MonthlyDimensionRollup[];
  readonly totalEventCount: number;
  /** Per-currency exact bigint minor-unit overage totals (never mixes currencies). */
  readonly overageTotalsByCurrencyMinor: Readonly<Record<string, bigint>>;
  readonly digestSha256: string;
}

/**
 * Tenant-scoped persistence contract for usage events and effective-dated rate rules.
 * Every method receives an `EntityManager` created inside `TenantScope.run(tenantId, ...)`.
 */
export interface UsageMeteringStore {
  findEventByIdempotencyKey(
    manager: EntityManager,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<UsageEventRecord | null>;

  sumPeriodQuantity(
    manager: EntityManager,
    tenantId: string,
    periodKey: string,
    dimension: UsageDimension,
  ): Promise<bigint>;

  insertEvent(
    manager: EntityManager,
    event: UsageEventRecord,
  ): Promise<UsageEventRecord>;

  listPeriodEvents(
    manager: EntityManager,
    tenantId: string,
    periodKey: string,
    dimension?: UsageDimension,
  ): Promise<readonly UsageEventRecord[]>;

  listRateRulesForDimension(
    manager: EntityManager,
    tenantId: string,
    dimension: UsageDimension,
  ): Promise<readonly UsageRateRule[]>;

  acquireTenantPeriodLock?(
    manager: EntityManager,
    tenantId: string,
    periodKey: string,
    dimension: UsageDimension,
  ): Promise<void>;
}

/**
 * Effective-dated trial policy config. Zero prices/rates hardcoded.
 */
export interface TrialPolicyRule {
  readonly id: string;
  readonly effectiveFrom: Date;
  readonly effectiveTo: Date | null;
  readonly freeTokenHardCap: bigint;
  readonly requireCardOrVerifiedEntityForHighCost: boolean;
  readonly highCostDimensions: readonly UsageDimension[];
  readonly disposableDomains: readonly string[];
  /** Optional policy flag; when true, common consumer webmail domains are rejected for B2B trial. */
  readonly rejectConsumerEmailDomains: boolean;
  readonly consumerEmailDomains: readonly string[];
  readonly sourceRef: string;
}

export interface TrialRegistryRecord {
  readonly tenantId: string;
  /** HMAC-SHA256 hex digest of normalized corporate email domain (no raw domain stored). */
  readonly domainHash: string;
  /** HMAC-SHA256 hex digest of normalized canonical email address (no raw email stored). */
  readonly emailHash: string;
  /** HMAC-SHA256 hex digest of canonical tax ID / registration number (no raw PII stored). */
  readonly taxIdHash: string | null;
  readonly hasCardOnFile: boolean;
  readonly isEntityVerified: boolean;
  readonly registeredAt: Date;
}

export interface RegisterTrialInput {
  readonly tenantId: string;
  readonly email: string;
  readonly taxId?: string | null;
  readonly hasCardOnFile: boolean;
  readonly isEntityVerified: boolean;
  readonly asOf?: Date;
}

export interface RegisterTrialResult {
  readonly allowed: true;
  readonly record: TrialRegistryRecord;
  readonly freeTokenHardCap: bigint;
  readonly policyId: string;
}

export interface AssertTrialOperationInput {
  readonly tenantId: string;
  readonly dimension: UsageDimension;
  readonly currentPeriodUsedUnits: bigint;
  readonly requestedQuantity: bigint;
  readonly asOf?: Date;
}

export interface TrialAbuseRuntimeConfig {
  /** Server-side HMAC secret (>= 32 chars). Fails closed when absent or too short. */
  readonly hmacSecret: string;
}

/**
 * Store contract for trial-abuse checks.
 * Global hash uniqueness checks store ONLY salted HMAC-SHA256 digests (never raw PII).
 */
export interface TrialAbuseStore {
  getActivePolicies(asOf: Date): Promise<readonly TrialPolicyRule[]>;
  findByDomainHash(domainHash: string): Promise<TrialRegistryRecord | null>;
  findByTaxIdHash(taxIdHash: string): Promise<TrialRegistryRecord | null>;
  findByTenantId(tenantId: string): Promise<TrialRegistryRecord | null>;
  saveTrialRecord(record: TrialRegistryRecord): Promise<TrialRegistryRecord>;
}

export class QuotaExceededException extends HttpException {
  readonly tenantId: string;
  readonly dimension: UsageDimension;
  readonly periodKey: string;
  readonly usedUnits: bigint;
  readonly requestedUnits: bigint;
  readonly capUnits: bigint;

  constructor(params: {
    tenantId: string;
    dimension: UsageDimension;
    periodKey: string;
    usedUnits: bigint;
    requestedUnits: bigint;
    capUnits: bigint;
    reason?: string;
  }) {
    super(
      {
        error: 'QUOTA_EXCEEDED',
        message:
          params.reason ??
          `Usage quota exceeded for ${params.dimension} in ${params.periodKey}: ` +
            `used ${params.usedUnits.toString()}, requested ${params.requestedUnits.toString()}, ` +
            `cap ${params.capUnits.toString()}.`,
        dimension: params.dimension,
        periodKey: params.periodKey,
        usedUnits: params.usedUnits.toString(),
        requestedUnits: params.requestedUnits.toString(),
        capUnits: params.capUnits.toString(),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    this.tenantId = params.tenantId;
    this.dimension = params.dimension;
    this.periodKey = params.periodKey;
    this.usedUnits = params.usedUnits;
    this.requestedUnits = params.requestedUnits;
    this.capUnits = params.capUnits;
  }
}

export class TrialAbuseBlockedException extends HttpException {
  readonly code:
    | 'DISPOSABLE_EMAIL_DOMAIN'
    | 'CONSUMER_EMAIL_DOMAIN'
    | 'DUPLICATE_TRIAL_DOMAIN'
    | 'DUPLICATE_TRIAL_TAX_ID';

  constructor(
    code:
      | 'DISPOSABLE_EMAIL_DOMAIN'
      | 'CONSUMER_EMAIL_DOMAIN'
      | 'DUPLICATE_TRIAL_DOMAIN'
      | 'DUPLICATE_TRIAL_TAX_ID',
    message: string,
  ) {
    super(
      {
        error: code,
        message,
      },
      code === 'DISPOSABLE_EMAIL_DOMAIN' || code === 'CONSUMER_EMAIL_DOMAIN'
        ? HttpStatus.BAD_REQUEST
        : HttpStatus.CONFLICT,
    );
    this.code = code;
  }
}
