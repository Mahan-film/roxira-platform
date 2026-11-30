import { MigrationInterface, QueryRunner } from 'typeorm';
import { disableTenantRls, enableTenantRls } from './data/tenant-rls';

/**
 * Plan entitlements and monthly usage metering (T145 / R5 Decision 2).
 *
 * - tenant_plans: per-tenant plan assignment, optional JSONB limit overrides, and rollover_day.
 * - usage_counters: per-tenant, per-meter, per-period usage counter with atomic updates.
 * Both tables have tenant_id, FORCE RLS, and grants to roxira_app.
 */
export class CreatePlanEntitlementsAndUsageCounters1789900090000 implements MigrationInterface {
  name = 'CreatePlanEntitlementsAndUsageCounters1789900090000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "tenant_plans" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "plan_key" varchar(64) NOT NULL DEFAULT 'starter',
        "limits" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "rollover_day" smallint NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tenant_plans" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_tenant_plans_tenant_id" UNIQUE ("tenant_id"),
        CONSTRAINT "CHK_tenant_plans_rollover_day" CHECK ("rollover_day" BETWEEN 1 AND 28)
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "usage_counters" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "meter" varchar(64) NOT NULL,
        "period_key" varchar(16) NOT NULL,
        "used" bigint NOT NULL DEFAULT 0,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_usage_counters" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_usage_counters_tenant_meter_period" UNIQUE ("tenant_id", "meter", "period_key"),
        CONSTRAINT "CHK_usage_counters_used_nonneg" CHECK ("used" >= 0)
      )
    `);

    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_usage_counters_tenant_period"
        ON "usage_counters" ("tenant_id", "period_key")
    `);

    await q.query(`
      DO $$
      BEGIN
        IF to_regclass('public.tenant_branches') IS NOT NULL THEN
          INSERT INTO "usage_counters" ("tenant_id", "meter", "period_key", "used")
          SELECT "tenant_id", 'branches', 'current', COUNT(*)::bigint
            FROM "tenant_branches"
           GROUP BY "tenant_id"
          ON CONFLICT ("tenant_id", "meter", "period_key") DO NOTHING;
        END IF;
        -- Owner decision 2026-11-30: every existing company gets the FULL plan so chat and OCR keep
        -- working after deploy (a tenant without a plan row is refused with 403). New sign-ups get
        -- config/plans.json "defaultPlan" from OrganizationsService. Idempotent.
        INSERT INTO "tenant_plans" ("tenant_id", "plan_key")
        SELECT "id", 'enterprise' FROM "tenants"
        ON CONFLICT ("tenant_id") DO NOTHING;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roxira_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "tenant_plans", "usage_counters" TO roxira_app;
        END IF;
      END $$;
    `);

    // RLS goes on after the backfills: FORCE RLS would otherwise block the owner role's own inserts.
    await enableTenantRls(q, 'tenant_plans');
    await enableTenantRls(q, 'usage_counters');
  }

  public async down(q: QueryRunner): Promise<void> {
    await disableTenantRls(q, 'usage_counters');
    await q.query(`DROP TABLE IF EXISTS "usage_counters"`);
    await disableTenantRls(q, 'tenant_plans');
    await q.query(`DROP TABLE IF EXISTS "tenant_plans"`);
  }
}
