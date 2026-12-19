import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TenantScope } from '../access/services/tenant-scope';
import { TrialAbuseGuardService } from './trial-abuse-guard.service';
import { UsageMeteringService } from './usage-metering.service';
import {
  TRIAL_ABUSE_CONFIG,
  TRIAL_ABUSE_STORE,
  TrialAbuseRuntimeConfig,
  TrialAbuseStore,
  USAGE_METERING_STORE,
  UsageMeteringStore,
} from './usage-metering.types';

/**
 * Multi-tenant usage metering & trial-abuse guard module (R31 / #1142, #1146).
 *
 * Provides `TenantScope` directly because `AccessModule` does not export it (Lesson 15).
 * Zero migrations are included here; callers supply Postgres-backed adapters for
 * `USAGE_METERING_STORE` and `TRIAL_ABUSE_STORE` once the corresponding migration PR lands.
 * Default adapters fail closed rather than silently storing data in memory.
 */
const FAIL_CLOSED_USAGE_STORE: UsageMeteringStore = {
  async findEventByIdempotencyKey() {
    throw new Error('USAGE_METERING_STORE is not bound; failing closed.');
  },
  async sumPeriodQuantity() {
    throw new Error('USAGE_METERING_STORE is not bound; failing closed.');
  },
  async insertEvent() {
    throw new Error('USAGE_METERING_STORE is not bound; failing closed.');
  },
  async listPeriodEvents() {
    throw new Error('USAGE_METERING_STORE is not bound; failing closed.');
  },
  async listRateRulesForDimension() {
    throw new Error('USAGE_METERING_STORE is not bound; failing closed.');
  },
};

const FAIL_CLOSED_TRIAL_STORE: TrialAbuseStore = {
  async getActivePolicies() {
    throw new Error('TRIAL_ABUSE_STORE is not bound; failing closed.');
  },
  async findByDomainHash() {
    throw new Error('TRIAL_ABUSE_STORE is not bound; failing closed.');
  },
  async findByTaxIdHash() {
    throw new Error('TRIAL_ABUSE_STORE is not bound; failing closed.');
  },
  async findByTenantId() {
    throw new Error('TRIAL_ABUSE_STORE is not bound; failing closed.');
  },
  async saveTrialRecord() {
    throw new Error('TRIAL_ABUSE_STORE is not bound; failing closed.');
  },
};

@Module({
  providers: [
    TenantScope,
    {
      provide: USAGE_METERING_STORE,
      useValue: FAIL_CLOSED_USAGE_STORE,
    },
    {
      provide: TRIAL_ABUSE_STORE,
      useValue: FAIL_CLOSED_TRIAL_STORE,
    },
    {
      provide: TRIAL_ABUSE_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService): TrialAbuseRuntimeConfig => ({
        hmacSecret: config.get<string>('TRIAL_ABUSE_HMAC_SECRET', ''),
      }),
    },
    UsageMeteringService,
    TrialAbuseGuardService,
  ],
  exports: [
    UsageMeteringService,
    TrialAbuseGuardService,
    USAGE_METERING_STORE,
    TRIAL_ABUSE_STORE,
    TRIAL_ABUSE_CONFIG,
  ],
})
export class UsageMeteringModule {}
