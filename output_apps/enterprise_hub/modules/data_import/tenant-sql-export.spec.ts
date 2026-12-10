import { TenantExportRepository } from './repositories/tenant-export.repository';
import { TenantSqlExportController } from './controllers/tenant-sql-export.controller';
import {
  quoteIdent,
  sqlLiteral,
  TENANT_SQL_SCHEMA_VERSION,
  TenantSqlExportService,
} from './services/tenant-sql-export.service';
import { loadSqlJs } from './parsers/sqljs-common';

const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function build(rows: Record<string, any[]>) {
  const repo = { fetchTenantData: jest.fn().mockResolvedValue(rows) } as unknown as jest.Mocked<TenantExportRepository>;
  return { repo, service: new TenantSqlExportService(repo) };
}

describe('tenant SQL / SQLite export', () => {
  it('escapes quotes, backslashes, newlines and control characters', () => {
    expect(sqlLiteral("O'Brien")).toBe("'O''Brien'");
    expect(sqlLiteral('a\\b')).toBe("E'a\\\\b'");
    expect(sqlLiteral("l1\nl2\r'x'")).toBe("E'l1\\nl2\\r''x'''");
    expect(sqlLiteral('x\u0001y')).toBe("E'x\\x01y'");
    expect(sqlLiteral('a\0b')).toBe("'ab'");
    expect(sqlLiteral(null)).toBe('NULL');
    expect(sqlLiteral('123456789012345678.90')).toBe("'123456789012345678.90'");
    expect(sqlLiteral({ k: "v'" })).toBe(`'{"k":"v''"}'`);
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
  });

  it('SQL export has the schema-version header and never contains tenant B rows', async () => {
    const { repo, service } = build({
      erp_parties: [
        { id: 1, tenant_id: A, name: "Ali's\nshop \\ co" },
        { id: 2, tenant_id: B, name: 'LEAK-B-ROW' },
      ],
      invoices: [{ id: 9, tenant_id: B, total: '5.00' }],
    });
    const file = await service.exportSql(A);
    const sql = file.body.toString('utf8');
    expect(repo.fetchTenantData).toHaveBeenCalledWith(A);
    expect(sql).toContain(`-- schema-version: ${TENANT_SQL_SCHEMA_VERSION}`);
    expect(sql).toContain("E'Ali''s\\nshop \\\\ co'");
    expect(sql).not.toContain('LEAK-B-ROW');
    expect(sql).not.toContain(B);
    expect(sql).toContain('-- table invoices: 0 rows');
    expect(sql.match(/^INSERT INTO/gm)).toHaveLength(1);
    expect(file.filename).toMatch(/\.sql$/);
  });

  it('SQLite export is a readable database with only tenant A rows and exact decimals', async () => {
    const { service } = build({
      erp_parties: [
        { id: 1, tenant_id: A, name: "Ali's\nshop \\ co", balance: '123456789012345678.90' },
        { id: 2, tenant_id: B, name: 'LEAK-B-ROW', balance: '1' },
      ],
    });
    const file = await service.exportSqlite(A);
    expect(file.body.subarray(0, 15).toString('latin1')).toBe('SQLite format 3');
    const SQL = await loadSqlJs();
    const db = new SQL.Database(new Uint8Array(file.body));
    const parties = db.exec('SELECT id, name, balance, tenant_id FROM "erp_parties"')[0].values;
    expect(parties).toEqual([[1, "Ali's\nshop \\ co", '123456789012345678.90', A]]);
    const meta = Object.fromEntries(db.exec('SELECT key, value FROM "_export_meta"')[0].values as string[][]);
    expect(meta.schema_version).toBe(TENANT_SQL_SCHEMA_VERSION);
    expect(meta.tenant_id).toBe(A);
    db.close();
    expect(file.body.includes(Buffer.from('LEAK-B-ROW'))).toBe(false);
  });

  it('controller streams both formats for the caller tenant only', async () => {
    const { service } = build({ erp_parties: [{ id: 1, tenant_id: A, name: 'x' }] });
    const controller = new TenantSqlExportController(service);
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => (headers[k] = v) };
    const req = { user: { tenantId: A }, tenantId: A } as any;
    const sql = await controller.exportSql(req, res as any);
    expect(headers['Content-Disposition']).toMatch(/attachment; filename="tenant-export-.*\.sql"/);
    expect(sql).toBeDefined();
    await controller.exportSqlite(req, res as any);
    expect(headers['Content-Disposition']).toMatch(/\.sqlite"/);
  });
});
