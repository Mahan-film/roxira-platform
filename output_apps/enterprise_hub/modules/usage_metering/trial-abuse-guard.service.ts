import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import {
  AssertTrialOperationInput,
  QuotaExceededException,
  RegisterTrialInput,
  RegisterTrialResult,
  TRIAL_ABUSE_CONFIG,
  TRIAL_ABUSE_STORE,
  TrialAbuseBlockedException,
  TrialAbuseRuntimeConfig,
  TrialAbuseStore,
  TrialPolicyRule,
  TrialRegistryRecord,
  UUID_PATTERN,
} from './usage-metering.types';
import { toPeriodKey } from './usage-metering.service';

const MIN_HMAC_SECRET_LENGTH = 32;

const GMAIL_ALIAS_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

const DEFAULT_FALLBACK_DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  'mailinator.com',
  'guerrillamail.com',
  'tempmail.com',
  '10minutemail.com',
  'yopmail.com',
  'throwawaymail.com',
  'trashmail.com',
]);

export interface NormalizedEmail {
  readonly canonicalEmail: string;
  readonly domain: string;
  readonly localPart: string;
}

/**
 * Normalizes an email address for abuse checks:
 * - Lowercases and trims whitespace.
 * - Strips `+tag` sub-addressing from the local part.
 * - Collapses `googlemail.com` -> `gmail.com` and removes dots in Gmail local parts.
 */
export function normalizeCorporateEmail(rawEmail: string): NormalizedEmail {
  if (typeof rawEmail !== 'string') {
    throw new BadRequestException('Email address is required.');
  }
  const trimmed = rawEmail.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (
    atIndex <= 0 ||
    atIndex === trimmed.length - 1 ||
    trimmed.indexOf('@') !== atIndex ||
    /\s/.test(trimmed)
  ) {
    throw new BadRequestException('Invalid email address format.');
  }

  let localPart = trimmed.slice(0, atIndex);
  let domain = trimmed.slice(atIndex + 1).replace(/\.+$/, '');

  if (!domain || !domain.includes('.') || domain.startsWith('.') || domain.includes('..')) {
    throw new BadRequestException('Invalid corporate email domain.');
  }

  // Strip plus-addressing tag (e.g. alice+trial2@company.com -> alice@company.com).
  const plusIndex = localPart.indexOf('+');
  if (plusIndex >= 0) {
    localPart = localPart.slice(0, plusIndex);
  }
  if (!localPart) {
    throw new BadRequestException('Invalid email local part.');
  }

  if (GMAIL_ALIAS_DOMAINS.has(domain)) {
    domain = 'gmail.com';
    localPart = localPart.replace(/\./g, '');
  }

  return {
    canonicalEmail: `${localPart}@${domain}`,
    domain,
    localPart,
  };
}

/**
 * Canonicalizes a tax ID / corporate registration number for deterministic HMAC hashing:
 * removes whitespace, hyphens, slashes, dots and uppercases ASCII characters.
 */
export function normalizeTaxIdentifier(rawTaxId: string): string {
  const normalized = rawTaxId
    .trim()
    .toUpperCase()
    .replace(/[\s\-/.]/g, '');
  if (!/^[A-Z0-9]{4,40}$/.test(normalized)) {
    throw new BadRequestException('Invalid tax identifier format.');
  }
  return normalized;
}

function assertValidHmacSecret(secret: string | undefined): string {
  if (!secret || secret.trim().length < MIN_HMAC_SECRET_LENGTH) {
    throw new Error(
      `TrialAbuseGuardService requires a server HMAC secret of at least ${MIN_HMAC_SECRET_LENGTH} characters; failing closed.`,
    );
  }
  return secret;
}

function hmacDigest(secret: string, namespace: string, value: string): string {
  return createHmac('sha256', secret)
    .update(`${namespace}:${value}`, 'utf8')
    .digest('hex');
}

function assertValidTenantId(tenantId: string): string {
  if (typeof tenantId !== 'string' || !UUID_PATTERN.test(tenantId)) {
    throw new BadRequestException('A valid UUID tenantId is required.');
  }
  return tenantId.toLowerCase();
}

/**
 * Trial-abuse controls (R31 / #1146):
 * - Normalizes corporate email domains, rejects disposable domains, normalizes plus-addressing.
 * - Stores ONLY salted HMAC-SHA256 digests in global lookup tables (zero raw PII).
 * - Enforces one free trial per unique normalized domain or tax identifier.
 * - Enforces free-token hard ceiling during trial.
 * - Gates high-cost operations behind card-on-file or verified-entity status.
 */
@Injectable()
export class TrialAbuseGuardService {
  constructor(
    @Inject(TRIAL_ABUSE_STORE)
    private readonly store: TrialAbuseStore,
    @Inject(TRIAL_ABUSE_CONFIG)
    private readonly config: TrialAbuseRuntimeConfig,
  ) {}

  async registerTrial(input: RegisterTrialInput): Promise<RegisterTrialResult> {
    const secret = assertValidHmacSecret(this.config?.hmacSecret);
    const tenantId = assertValidTenantId(input.tenantId);
    const asOf = input.asOf ?? new Date();
    const policy = await this.resolvePolicy(asOf);

    const { canonicalEmail, domain } = normalizeCorporateEmail(input.email);

    const disposable = new Set([
      ...DEFAULT_FALLBACK_DISPOSABLE_DOMAINS,
      ...policy.disposableDomains.map((d) => d.trim().toLowerCase()),
    ]);
    if (this.matchesDomainList(domain, disposable)) {
      throw new TrialAbuseBlockedException(
        'DISPOSABLE_EMAIL_DOMAIN',
        'Disposable email domains are not eligible for a free trial.',
      );
    }

    if (policy.rejectConsumerEmailDomains) {
      const consumer = new Set(
        policy.consumerEmailDomains.map((d) => d.trim().toLowerCase()),
      );
      if (this.matchesDomainList(domain, consumer)) {
        throw new TrialAbuseBlockedException(
          'CONSUMER_EMAIL_DOMAIN',
          'A corporate email domain is required for a free trial.',
        );
      }
    }

    const domainHash = hmacDigest(secret, 'trial-domain', domain);
    const emailHash = hmacDigest(secret, 'trial-email', canonicalEmail);
    const taxIdHash =
      input.taxId && input.taxId.trim().length > 0
        ? hmacDigest(secret, 'trial-tax-id', normalizeTaxIdentifier(input.taxId))
        : null;

    const existingTenant = await this.store.findByTenantId(tenantId);
    if (existingTenant) {
      throw new ConflictException(
        'A trial registration already exists for this tenant.',
      );
    }

    const existingDomain = await this.store.findByDomainHash(domainHash);
    if (existingDomain) {
      throw new TrialAbuseBlockedException(
        'DUPLICATE_TRIAL_DOMAIN',
        'A free trial has already been claimed for this corporate email domain.',
      );
    }

    if (taxIdHash) {
      const existingTaxId = await this.store.findByTaxIdHash(taxIdHash);
      if (existingTaxId) {
        throw new TrialAbuseBlockedException(
          'DUPLICATE_TRIAL_TAX_ID',
          'A free trial has already been claimed for this tax identifier.',
        );
      }
    }

    const record: TrialRegistryRecord = {
      tenantId,
      domainHash,
      emailHash,
      taxIdHash,
      hasCardOnFile: input.hasCardOnFile === true,
      isEntityVerified: input.isEntityVerified === true,
      registeredAt: asOf,
    };

    const persisted = await this.store.saveTrialRecord(record);
    return {
      allowed: true,
      record: persisted,
      freeTokenHardCap: policy.freeTokenHardCap,
      policyId: policy.id,
    };
  }

  /**
   * Enforces trial free-token ceiling and card-on-file / verified-entity gate
   * for high-cost operations. Fails closed if the tenant has no trial record.
   */
  async assertOperationAllowed(
    input: AssertTrialOperationInput,
  ): Promise<void> {
    const tenantId = assertValidTenantId(input.tenantId);
    if (
      typeof input.requestedQuantity !== 'bigint' ||
      input.requestedQuantity <= 0n
    ) {
      throw new BadRequestException(
        'requestedQuantity must be a positive bigint.',
      );
    }
    if (
      typeof input.currentPeriodUsedUnits !== 'bigint' ||
      input.currentPeriodUsedUnits < 0n
    ) {
      throw new BadRequestException(
        'currentPeriodUsedUnits must be a non-negative bigint.',
      );
    }

    const asOf = input.asOf ?? new Date();
    const policy = await this.resolvePolicy(asOf);
    const trialRecord = await this.store.findByTenantId(tenantId);

    if (!trialRecord) {
      throw new ForbiddenException(
        'Trial status could not be verified for this tenant; failing closed.',
      );
    }

    if (
      policy.requireCardOrVerifiedEntityForHighCost &&
      policy.highCostDimensions.includes(input.dimension) &&
      !trialRecord.hasCardOnFile &&
      !trialRecord.isEntityVerified
    ) {
      throw new ForbiddenException(
        `High-cost operation "${input.dimension}" requires a card on file or verified legal entity during trial.`,
      );
    }

    if (input.dimension === 'AI_FREE_TOKENS') {
      if (
        input.currentPeriodUsedUnits + input.requestedQuantity >
        policy.freeTokenHardCap
      ) {
        throw new QuotaExceededException({
          tenantId,
          dimension: input.dimension,
          periodKey: toPeriodKey(asOf),
          usedUnits: input.currentPeriodUsedUnits,
          requestedUnits: input.requestedQuantity,
          capUnits: policy.freeTokenHardCap,
          reason:
            `Trial free-token ceiling exceeded: used ${input.currentPeriodUsedUnits.toString()}, ` +
            `requested ${input.requestedQuantity.toString()}, cap ${policy.freeTokenHardCap.toString()}.`,
        });
      }
    }
  }

  private async resolvePolicy(asOf: Date): Promise<TrialPolicyRule> {
    const timeMs = asOf.getTime();
    if (Number.isNaN(timeMs)) {
      throw new BadRequestException('Invalid policy evaluation timestamp.');
    }

    const candidates = await this.store.getActivePolicies(asOf);
    const active = candidates.filter((policy) => {
      const fromMs = policy.effectiveFrom.getTime();
      const toMs = policy.effectiveTo ? policy.effectiveTo.getTime() : null;
      return fromMs <= timeMs && (toMs === null || timeMs <= toMs);
    });

    if (active.length === 0) {
      throw new ForbiddenException(
        `No effective-dated trial policy found for ${asOf.toISOString()}; failing closed.`,
      );
    }
    if (active.length > 1) {
      throw new ConflictException(
        `Ambiguous overlapping trial policies found for ${asOf.toISOString()}.`,
      );
    }
    const policy = active[0];
    if (policy.freeTokenHardCap < 0n) {
      throw new BadRequestException(
        `Trial policy ${policy.id} has a negative freeTokenHardCap.`,
      );
    }
    return policy;
  }

  private matchesDomainList(
    domain: string,
    blocked: ReadonlySet<string>,
  ): boolean {
    if (blocked.has(domain)) return true;
    const labels = domain.split('.');
    for (let i = 1; i < labels.length - 1; i += 1) {
      if (blocked.has(labels.slice(i).join('.'))) {
        return true;
      }
    }
    return false;
  }
}
