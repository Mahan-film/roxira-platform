import { Injectable } from '@nestjs/common';
import { TenantExportRepository } from '../repositories/tenant-export.repository';
import { loadSqlJs } from '../parsers/sqljs-common';

/** Bump when the exported table set or column layout changes. */
export const TENANT_SQL_SCHEMA_VERSION = '1.0';

export type SqlRow = Record<string, unknown>;

/** Double-quoted SQL identifier (quotes doubled). */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""').replace(/\0/g, '')}"`;
}

/**
 * One SQL literal (PostgreSQL syntax). Strings with a quote, backslash or control character use
 * the E'' form so the file loads the same with standard_conforming_strings on or off; plain
 * strings use the ordinary '' form. NUL bytes are dropped (PostgreSQL cannot store them).
 */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (value instanceof Date) return sqlLiteral(value.toISOString());
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `decode('${Buffer.from(value).toString('hex')}', 'hex')`;
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const clean = text.replace(/\0/g, '');
  // eslint-disable-next-line no-control-regex
  if (!/[\\\u0000-\u001f\u007f]/.test(clean)) {
    return `'${clean.replace(/'/g, "''")}'`;
  }
  const escaped = clean
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "''")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `E'${escaped}'`;
}

export interface TenantSqlExport {
  body: Buffer;
  filename: string;
  contentType: string;
}

/**
 * SQL and SQLite exports of the tenant's own rows (EU Data Act exit right). Rows come from
 * TenantExportRepository (TenantScope + WHERE tenant_id); the service filters again on
 * tenant_id so a repository bug can never leak another tenant's row into a file.
 */
@Injectable()
export class TenantSqlExportService {
  constructor(private readonly exportRepo: TenantExportRepository) {}

  private async ownRows(tenantId: string): Promise<Record<string, SqlRow[]>> {
    const data = await this.exportRepo.fetchTenantData(tenantId);
    const own: Record<string, SqlRow[]> = {};
    for (const [table, rows] of Object.entries(data)) {
      own[table] = (rows ?? []).filter((row) => row && row['tenant_id'] === tenantId);
    }
    return own;
  }

  private columnsOf(rows: SqlRow[]): string[] {
    const set = new Set<string>();
    rows.forEach((row) => Object.keys(row).forEach((key) => set.add(key)));
    return [...set];
  }

  private stamp(): string {
    return new Date().toISOString();
  }

  /** INSERT statements in one transaction, with a schema-version header comment. */
  async exportSql(tenantId: string): Promise<TenantSqlExport> {
    const data = await this.ownRows(tenantId);
    const exportedAt = this.stamp();
    const lines: string[] = [
      '-- Roxira tenant data export (SQL, PostgreSQL syntax)',
      `-- schema-version: ${TENANT_SQL_SCHEMA_VERSION}`,
      `-- tenant: ${tenantId.replace(/[^0-9a-fA-F-]/g, '')}`,
      `-- exported-at: ${exportedAt}`,
      ...Object.entries(data).map(([table, rows]) => `-- table ${table.replace(/[^\w]/g, '')}: ${rows.length} rows`),
      'BEGIN;',
    ];
    for (const [table, rows] of Object.entries(data)) {
      const columns = this.columnsOf(rows);
      for (const row of rows) {
        lines.push(
          `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns
            .map((column) => sqlLiteral(row[column]))
            .join(', ')});`,
        );
      }
    }
    lines.push('COMMIT;', '');
    return {
      body: Buffer.from(lines.join('\n'), 'utf8'),
      filename: `tenant-export-${exportedAt.slice(0, 10)}.sql`,
      contentType: 'application/sql; charset=utf-8',
    };
  }

  /** A SQLite file (sql.js) with one table per core table plus an _export_meta table. */
  async exportSqlite(tenantId: string): Promise<TenantSqlExport> {
    const data = await this.ownRows(tenantId);
    const exportedAt = this.stamp();
    const SQL = await loadSqlJs();
    const db = new SQL.Database();
    try {
      db.run('CREATE TABLE "_export_meta" ("key" TEXT PRIMARY KEY, "value" TEXT)');
      const meta = db.prepare('INSERT INTO "_export_meta" ("key", "value") VALUES (?, ?)');
      meta.run(['schema_version', TENANT_SQL_SCHEMA_VERSION]);
      meta.run(['tenant_id', tenantId]);
      meta.run(['exported_at', exportedAt]);
      for (const [table, rows] of Object.entries(data)) {
        meta.run([`rows:${table}`, String(rows.length)]);
      }
      meta.free();

      for (const [table, rows] of Object.entries(data)) {
        const columns = this.columnsOf(rows);
        if (columns.length === 0) continue;
        db.run(`CREATE TABLE ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')})`);
        const insert = db.prepare(
          `INSERT INTO ${quoteIdent(table)} VALUES (${columns.map(() => '?').join(', ')})`,
        );
        for (const row of rows) {
          insert.run(columns.map((column) => this.sqliteValue(row[column])));
        }
        insert.free();
      }
      return {
        body: Buffer.from(db.export()),
        filename: `tenant-export-${exportedAt.slice(0, 10)}.sqlite`,
        contentType: 'application/vnd.sqlite3',
      };
    } finally {
      db.close();
    }
  }

  /** Exact values only: decimals stay strings, objects become JSON text. */
  private sqliteValue(value: unknown): string | number | Uint8Array | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) return new Uint8Array(value);
    if (value instanceof Uint8Array) return value;
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
}
