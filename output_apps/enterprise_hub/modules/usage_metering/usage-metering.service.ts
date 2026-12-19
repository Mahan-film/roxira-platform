import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { formatCurrencyMinor } from '../accounting/money';
import { TenantScope } from '../access/services/tenant-scope';
import {
  MonthlyDimensionRollup,
  MonthlyUsageRollup,
  PERIOD_KEY_PATTERN,
  QuotaExceededException,
  RecordUsageEventInput,
  RecordUsageEventResult,
  USAGE_DIMENSIONS,
  USAGE_METERING_STORE,
  UUID_PATTERN,
  UsageAlert,
  UsageDimension,
  UsageEventRecord,
  UsageMeteringStore,
  UsageRateRule,
} from './usage-metering.types';

/**
 * Pure bigint overage fee calculation.
 * Never uses floating-point math or Number().
 */
export function calculateOverageMinor(params: {
  usedUnits: bigint;
  includedUnits: bigint;
  billingBlockSize: bigint;
  overageUnitFeeMinor: bigint;
}): { overageUnits: bigint; overageFeeMinor: bigint } {
  const { usedUnits, includedUnits, billingBlockSize, overageUnitFeeMinor } =
    params;

  if (usedUnits < 0n || includedUnits < 0n || overageUnitFeeMinor < 0n) {
    throw new BadRequestException('Usage and fee values must be non-negative.');
  }
  if (billingBlockSize <= 0n) {
    throw new BadRequestException('billingBlockSize must be a positive integer.');
  }

  const overageUnits =
    usedUnits > includedUnits ? usedUnits - includedUnits : 0n;
  if (overageUnits === 0n || overageUnitFeeMinor === 0n) {
    return { overageUnits, overageFeeMinor: 0n };
  }

  // Exact ceiling division in pure bigint: ceil(overageUnits / billingBlockSize)
  const billableBlocks =
    (overageUnits + billingBlockSize - 1n) / billingBlockSize;
  const overageFeeMinor = billableBlocks * overageUnitFeeMinor;
  return { overageUnits, overageFeeMinor };
}

/** Formats a Date as UTC billing period `YYYY-MM`. */
export function toPeriodKey(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new BadRequestException('Invalid occurredAt timestamp.');
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/** Canonical SHA-256 request fingerprint for idempotency conflict detection (Lesson 18). */
export function computeUsageFingerprint(params: {
  tenantId: string;
  dimension: UsageDimension;
  quantity: bigint;
  periodKey: string;
  sourceService: string;
  correlationId: string | null;
}): string {
  const canonical = JSON.stringify([
    params.tenantId.toLowerCase(),
    params.dimension,
    params.quantity.toString(),
    params.periodKey,
    params.sourceService.trim(),
    params.correlationId ? params.correlationId.trim() : null,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Deterministic SHA-256 digest over raw usage events so rollups are auditable against source rows. */
export function computeRollupDigest(
  events: readonly UsageEventRecord[],
): string {
  const sorted = [...events].sort((a, b) => a.id.localeCompare(b.id));
  const payload = sorted.map((e) => [
    e.id,
    e.tenantId.toLowerCase(),
    e.dimension,
    e.quantity.toString(),
    e.periodKey,
    e.idempotencyKey,
  ]);
  return createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

/**
 * Selects the unique effective-dated rule covering `at`.
 * Fails closed if zero rules match or multiple rules overlap ambiguously.
 */
export function resolveEffectiveRateRule(
  rules: readonly UsageRateRule[],
  dimension: UsageDimension,
  at: Date,
): UsageRateRule {
  const timeMs = at.getTime();
  if (Number.isNaN(timeMs)) {
    throw new BadRequestException('Invalid effective date.');
  }

  const matching = rules.filter((rule) => {
    if (rule.dimension !== dimension) return false;
    const fromMs = rule.effectiveFrom.getTime();
    const toMs = rule.effectiveTo ? rule.effectiveTo.getTime() : null;
    if (Number.isNaN(fromMs) || (toMs !== null && Number.isNaN(toMs))) {
      return false;
    }
    return fromMs <= timeMs && (toMs === null || timeMs <= toMs);
  });

  if (matching.length === 0) {
    throw new QuotaExceededException({
      tenantId: 'unknown',
      dimension,
      periodKey: toPeriodKey(at),
      usedUnits: 0n,
      requestedUnits: 0n,
      capUnits: 0n,
      reason: `No effective-dated metering rule configured for ${dimension} at ${at.toISOString()}; failing closed.`,
    });
  }

  if (matching.length > 1) {
    throw new ConflictException(
      `Ambiguous overlapping metering rules for ${dimension} at ${at.toISOString()}.`,
    );
  }

  return matching[0];
}

function assertValidTenantId(tenantId: string): string {
  if (typeof tenantId !== 'string' || !UUID_PATTERN.test(tenantId)) {
    throw new BadRequestException('A valid UUID tenantId is required.');
  }
  return tenantId.toLowerCase();
}

function assertValidDimension(dimension: UsageDimension): void {
  if (!USAGE_DIMENSIONS.includes(dimension)) {
    throw new BadRequestException(`Unsupported usage dimension: ${String(dimension)}.`);
  }
}

function assertValidPeriodKey(periodKey: string): void {
  if (typeof periodKey !== 'string' || !PERIOD_KEY_PATTERN.test(periodKey)) {
    throw new BadRequestException(
      `Invalid billing period "${periodKey}": expected YYYY-MM.`,
    );
  }
}

/**
 * Multi-tenant usage metering service (R31 / #1142).
 *
 * - Every query executes inside `TenantScope.run(tenantId, ...)`.
 * - Zero AGPL dependencies; zero hardcoded prices or statutory numbers.
 * - Enforces idempotency fingerprints (same key + altered body => HTTP 409).
 * - Enforces soft-warning thresholds (default 80%) and hard caps (100% => HTTP 429).
 * - Computes exact bigint minor-unit overage fees using `modules/accounting/money.ts`.
 */
@Injectable()
export class UsageMeteringService {
  constructor(
    private readonly tenantScope: TenantScope,
    @Inject(USAGE_METERING_STORE)
    private readonly store: UsageMeteringStore,
  ) {}

  async recordEvent(input: RecordUsageEventInput): Promise<RecordUsageEventResult> {
    const tenantId = assertValidTenantId(input.tenantId);
    assertValidDimension(input.dimension);

    if (typeof input.quantity !== 'bigint' || input.quantity <= 0n) {
      throw new BadRequestException('Usage quantity must be a positive bigint.');
    }

    const idempotencyKey =
      typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw new BadRequestException('A valid idempotencyKey (1..200 chars) is required.');
    }

    const sourceService =
      typeof input.sourceService === 'string' ? input.sourceService.trim() : '';
    if (!sourceService) {
      throw new BadRequestException('sourceService is required.');
    }

    const occurredAt = input.occurredAt ?? new Date();
    const periodKey = toPeriodKey(occurredAt);
    const correlationId = input.correlationId ? input.correlationId.trim() : null;

    const requestFingerprint = computeUsageFingerprint({
      tenantId,
      dimension: input.dimension,
      quantity: input.quantity,
      periodKey,
      sourceService,
      correlationId,
    });

    return this.tenantScope.run(tenantId, async (manager) => {
      if (this.store.acquireTenantPeriodLock) {
        await this.store.acquireTenantPeriodLock(
          manager,
          tenantId,
          periodKey,
          input.dimension,
        );
      }

      const rules = await this.store.listRateRulesForDimension(
        manager,
        tenantId,
        input.dimension,
      );
      let rule: UsageRateRule;
      try {
        rule = resolveEffectiveRateRule(rules, input.dimension, occurredAt);
      } catch (err) {
        if (err instanceof QuotaExceededException) {
          throw new QuotaExceededException({
            tenantId,
            dimension: input.dimension,
            periodKey,
            usedUnits: 0n,
            requestedUnits: input.quantity,
            capUnits: 0n,
            reason: `No effective-dated metering rule configured for ${input.dimension} in ${periodKey}; failing closed.`,
          });
        }
        throw err;
      }

      this.validateRule(rule);

      const existing = await this.store.findEventByIdempotencyKey(
        manager,
        tenantId,
        idempotencyKey,
      );
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          throw new ConflictException(
            `Idempotency key "${idempotencyKey}" was already used with a different payload.`,
          );
        }
        const currentUsed = await this.store.sumPeriodQuantity(
          manager,
          tenantId,
          periodKey,
          input.dimension,
        );
        const { overageUnits, overageFeeMinor } = calculateOverageMinor({
          usedUnits: currentUsed,
          includedUnits: rule.includedUnits,
          billingBlockSize: rule.billingBlockSize,
          overageUnitFeeMinor: rule.overageUnitFeeMinor,
        });
        return {
          event: existing,
          idempotentReplay: true,
          periodUsedUnits: currentUsed,
          includedUnits: rule.includedUnits,
          hardCapUnits: rule.hardCapUnits,
          overageUnits,
          overageFeeMinor,
          overageFeeFormatted: formatCurrencyMinor(overageFeeMinor, rule.currency),
          currency: rule.currency,
          alerts: this.evaluateAlerts(
            input.dimension,
            periodKey,
            currentUsed,
            rule,
            false,
          ),
        };
      }

      const currentUsed = await this.store.sumPeriodQuantity(
        manager,
        tenantId,
        periodKey,
        input.dimension,
      );
      const effectiveCap = rule.allowOverage
        ? rule.hardCapUnits
        : rule.hardCapUnits < rule.includedUnits
          ? rule.hardCapUnits
          : rule.includedUnits;

      if (currentUsed + input.quantity > effectiveCap) {
        throw new QuotaExceededException({
          tenantId,
          dimension: input.dimension,
          periodKey,
          usedUnits: currentUsed,
          requestedUnits: input.quantity,
          capUnits: effectiveCap,
        });
      }

      const eventRecord: UsageEventRecord = {
        id: randomUUID(),
        tenantId,
        dimension: input.dimension,
        quantity: input.quantity,
        periodKey,
        occurredAt,
        idempotencyKey,
        requestFingerprint,
        sourceService,
        correlationId,
        createdAt: new Date(),
      };

      const persisted = await this.store.insertEvent(manager, eventRecord);
      const newUsed = currentUsed + persisted.quantity;

      const { overageUnits, overageFeeMinor } = calculateOverageMinor({
        usedUnits: newUsed,
        includedUnits: rule.includedUnits,
        billingBlockSize: rule.billingBlockSize,
        overageUnitFeeMinor: rule.overageUnitFeeMinor,
      });

      const crossedIntoOverage =
        currentUsed <= rule.includedUnits && newUsed > rule.includedUnits;

      return {
        event: persisted,
        idempotentReplay: false,
        periodUsedUnits: newUsed,
        includedUnits: rule.includedUnits,
        hardCapUnits: effectiveCap,
        overageUnits,
        overageFeeMinor,
        overageFeeFormatted: formatCurrencyMinor(overageFeeMinor, rule.currency),
        currency: rule.currency,
        alerts: this.evaluateAlerts(
          input.dimension,
          periodKey,
          newUsed,
          rule,
          crossedIntoOverage,
        ),
      };
    });
  }

  async computeMonthlyRollup(
    tenantIdInput: string,
    periodKey: string,
    asOf?: Date,
  ): Promise<MonthlyUsageRollup> {
    const tenantId = assertValidTenantId(tenantIdInput);
    assertValidPeriodKey(periodKey);

    const referenceDate = asOf ?? endOfPeriodUtc(periodKey);

    return this.tenantScope.run(tenantId, async (manager) => {
      const allEvents = await this.store.listPeriodEvents(
        manager,
        tenantId,
        periodKey,
      );

      const byDimension = new Map<UsageDimension, UsageEventRecord[]>();
      for (const dim of USAGE_DIMENSIONS) {
        byDimension.set(dim, []);
      }
      for (const ev of allEvents) {
        if (ev.tenantId.toLowerCase() !== tenantId) {
          throw new ConflictException(
            'Cross-tenant event detected inside TenantScope rollup; aborting.',
          );
        }
        const bucket = byDimension.get(ev.dimension);
        if (bucket) {
          bucket.push(ev);
        }
      }

      const dimensionRollups: MonthlyDimensionRollup[] = [];
      const totalsByCurrency: Record<string, bigint> = {};
      let totalEventCount = 0;

      for (const dim of USAGE_DIMENSIONS) {
        const events = byDimension.get(dim) ?? [];
        const rules = await this.store.listRateRulesForDimension(
          manager,
          tenantId,
          dim,
        );

        let rule: UsageRateRule;
        try {
          rule = resolveEffectiveRateRule(rules, dim, referenceDate);
        } catch (err) {
          if (events.length === 0 && err instanceof QuotaExceededException) {
            continue;
          }
          if (err instanceof QuotaExceededException) {
            throw new QuotaExceededException({
              tenantId,
              dimension: dim,
              periodKey,
              usedUnits: events.reduce((acc, e) => acc + e.quantity, 0n),
              requestedUnits: 0n,
              capUnits: 0n,
              reason: `No effective-dated metering rule configured for ${dim} in ${periodKey}; failing closed.`,
            });
          }
          throw err;
        }

        this.validateRule(rule);

        const totalQuantity = events.reduce((sum, ev) => sum + ev.quantity, 0n);
        const { overageUnits, overageFeeMinor } = calculateOverageMinor({
          usedUnits: totalQuantity,
          includedUnits: rule.includedUnits,
          billingBlockSize: rule.billingBlockSize,
          overageUnitFeeMinor: rule.overageUnitFeeMinor,
        });

        const effectiveCap = rule.allowOverage
          ? rule.hardCapUnits
          : rule.hardCapUnits < rule.includedUnits
            ? rule.hardCapUnits
            : rule.includedUnits;

        const softWarnTriggered =
          effectiveCap > 0n &&
          totalQuantity * 100n >= effectiveCap * BigInt(rule.softWarnPercent);
        const hardCapReached = totalQuantity >= effectiveCap;

        totalsByCurrency[rule.currency] =
          (totalsByCurrency[rule.currency] ?? 0n) + overageFeeMinor;
        totalEventCount += events.length;

        dimensionRollups.push({
          tenantId,
          periodKey,
          dimension: dim,
          eventCount: events.length,
          totalQuantity,
          includedUnits: rule.includedUnits,
          hardCapUnits: effectiveCap,
          overageUnits,
          overageFeeMinor,
          overageFeeFormatted: formatCurrencyMinor(overageFeeMinor, rule.currency),
          currency: rule.currency,
          softWarnTriggered,
          hardCapReached,
          digestSha256: computeRollupDigest(events),
        });
      }

      return {
        tenantId,
        periodKey,
        dimensions: dimensionRollups,
        totalEventCount,
        overageTotalsByCurrencyMinor: totalsByCurrency,
        digestSha256: computeRollupDigest(allEvents),
      };
    });
  }

  private validateRule(rule: UsageRateRule): void {
    if (
      !Number.isInteger(rule.softWarnPercent) ||
      rule.softWarnPercent < 1 ||
      rule.softWarnPercent > 100
    ) {
      throw new BadRequestException(
        `Invalid softWarnPercent (${rule.softWarnPercent}) on rule ${rule.id}.`,
      );
    }
    if (rule.includedUnits < 0n || rule.hardCapUnits < 0n) {
      throw new BadRequestException(
        `Negative cap on metering rule ${rule.id}.`,
      );
    }
    if (rule.billingBlockSize <= 0n || rule.overageUnitFeeMinor < 0n) {
      throw new BadRequestException(
        `Invalid overage billing configuration on rule ${rule.id}.`,
      );
    }
    if (!rule.sourceRef || !rule.sourceRef.trim()) {
      throw new BadRequestException(
        `Metering rule ${rule.id} is missing required sourceRef.`,
      );
    }
    // Validate currency code exists in ISO 4217 table (fails closed on unknown codes).
    formatCurrencyMinor(0n, rule.currency);
  }

  private evaluateAlerts(
    dimension: UsageDimension,
    periodKey: string,
    usedUnits: bigint,
    rule: UsageRateRule,
    crossedIntoOverage: boolean,
  ): UsageAlert[] {
    const alerts: UsageAlert[] = [];
    const effectiveCap = rule.allowOverage
      ? rule.hardCapUnits
      : rule.hardCapUnits < rule.includedUnits
        ? rule.hardCapUnits
        : rule.includedUnits;

    if (
      effectiveCap > 0n &&
      usedUnits * 100n >= effectiveCap * BigInt(rule.softWarnPercent)
    ) {
      alerts.push({
        level: 'SOFT_WARN',
        dimension,
        periodKey,
        usedUnits,
        capUnits: effectiveCap,
        thresholdPercent: rule.softWarnPercent,
      });
    }

    if (crossedIntoOverage && rule.allowOverage) {
      alerts.push({
        level: 'OVERAGE_STARTED',
        dimension,
        periodKey,
        usedUnits,
        capUnits: rule.includedUnits,
        thresholdPercent: 100,
      });
    }

    return alerts;
  }
}

function endOfPeriodUtc(periodKey: string): Date {
  const [yearStr, monthStr] = periodKey.split('-');
  const year = BigInt(yearStr);
  const month = BigInt(monthStr);
  // Last millisecond of the requested UTC month.
  const nextYear = month === 12n ? year + 1n : year;
  const nextMonth = month === 12n ? 0n : month;
  return new Date(
    Date.UTC(
      Number(nextYear), // money-ok: UTC calendar year integer for Date.UTC
      Number(nextMonth), // money-ok: UTC calendar month integer for Date.UTC
      1,
      0,
      0,
      0,
      0,
    ) - 1,
  );
}
