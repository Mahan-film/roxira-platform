import 'reflect-metadata';
import { QueryRunner } from 'typeorm';
import { AddMissingLeadingTenantIndexes1789900150000 } from '../../../migrations/1789900150000-AddMissingLeadingTenantIndexes';
import { createTestDatabase, describePg, TestDatabaseContext } from '../../../test/support/test-pg';

const EXPECTED_TABLES = [
  'bulk_import_rows',
  'capture_files',
  'capture_vendor_rules',
  'fin_balance_reconciliation_log',
  'statutory_parameters',
] as const;

const EXPECTED_INDEXES = [
  'IDX_bulk_import_rows_tenant_job',
  'IDX_capture_files_tenant_doc',
  'IDX_capture_vendor_rules_tenant_vendor',
  'IDX_fin_balance_reconciliation_log_tenant_reconciled',
  'IDX_statutory_parameters_tenant_lookup',
] as const;

describe('AddMissingLeadingTenantIndexes1789900150000 (metadata & SQL contract)', () => {
  it('uses TypeORM default transaction mode with bounded lock/statement timeouts', () => {
    const migration = new AddMissingLeadingTenantIndexes1789900150000();
    expect(migration.name).toBe('AddMissingLeadingTenantIndexes1789900150000');
    expect('transaction' in migration).toBe(false);
  });

  it('emits bounded timeouts and 5 idempotent CREATE/DROP INDEX statements', async () => {
    const migration = new AddMissingLeadingTenantIndexes1789900150000();
    const upQueries: string[] = [];
    const downQueries: string[] = [];
    const mockUpRunner = {
      query: async (sql: string) => {
        upQueries.push(sql);
      },
    } as unknown as QueryRunner;
    const mockDownRunner = {
      query: async (sql: string) => {
        downQueries.push(sql);
      },
    } as unknown as QueryRunner;

    await migration.up(mockUpRunner);
    await migration.down(mockDownRunner);

    expect(upQueries).toHaveLength(7);
    expect(downQueries).toHaveLength(7);
    expect(upQueries[0]).toContain("SET LOCAL lock_timeout = '5s'");
    expect(upQueries[1]).toContain("SET LOCAL statement_timeout = '30s'");

    for (const idx of EXPECTED_INDEXES) {
      expect(upQueries.some((q) => q.includes('CREATE INDEX IF NOT EXISTS') && q.includes(idx))).toBe(true);
      expect(downQueries.some((q) => q.includes('DROP INDEX IF EXISTS') && q.includes(idx))).toBe(true);
    }
    for (const tbl of EXPECTED_TABLES) {
      expect(upQueries.some((q) => q.includes(`"${tbl}" ("tenant_id"`))).toBe(true);
    }
  });
});

describePg('AddMissingLeadingTenantIndexes1789900150000 (live PostgreSQL verification)', () => {
  let ctx: TestDatabaseContext;

  beforeAll(async () => {
    ctx = await createTestDatabase('h4_rls_idx');
  });

  afterAll(async () => {
    await ctx?.cleanup();
  });

  it('verifies all 5 FORCE RLS tables have a valid leading tenant_id B-tree index in pg_indexes', async () => {
    const rows = await ctx.rawQuery<{ tablename: string; indexname: string; indexdef: string }>(
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])
         AND indexname = ANY($2::text[])
       ORDER BY tablename`,
      [EXPECTED_TABLES, EXPECTED_INDEXES],
    );

    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.indexdef).toMatch(/USING btree \(tenant_id\b/);
    }
  });
});
