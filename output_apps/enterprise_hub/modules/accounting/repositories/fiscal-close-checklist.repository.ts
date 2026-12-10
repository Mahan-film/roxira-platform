import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';

export interface ChecklistCounts {
  draftVouchers: number;
  unbalancedEntries: number;
  unmatchedBankLines: number;
  undepreciatedAssets: number;
  draftSalesInvoices: number;
  draftPurchaseInvoices: number;
  unreconciledCheques: number;
}

export interface ActiveLockRow {
  periodStart: string;
  periodEnd: string;
}

/**
 * Read-only counts for the fiscal-year pre-close checklist. Every query is filtered by tenant and
 * runs under the tenant's RLS scope (on the caller's transaction when there is one).
 */
@Injectable()
export class FiscalCloseChecklistRepository {
  constructor(private readonly scope: TenantScope) {}

  async counts(
    tenantId: string,
    year: { startDate: string; endDate: string },
    depreciation: { year: number; month: number } | null,
    manager?: EntityManager,
  ): Promise<ChecklistCounts> {
    const { startDate: from, endDate: to } = year;
    const one = async (m: EntityManager, sql: string, params: unknown[]): Promise<number> => {
      const rows: Array<{ n: string | number }> = await m.query(sql, params);
      return Number(rows[0]?.n ?? 0);
    };
    return this.scope.within(tenantId, manager, async (m) => ({
      draftVouchers: await one(
        m,
        `SELECT COUNT(*) AS n FROM fin_journal_entries e
          WHERE e.tenant_id = $1 AND e.status IN ('DRAFT', 'TEMPORARY')
            AND CAST(e.date AS date) BETWEEN $2 AND $3`,
        [tenantId, from, to],
      ),
      unbalancedEntries: await one(
        m,
        `SELECT COUNT(*) AS n FROM (
           SELECT e.id FROM fin_journal_entries e
             JOIN fin_journal_entry_lines l ON l.journal_entry_id = e.id AND l.tenant_id = e.tenant_id
            WHERE e.tenant_id = $1 AND e.status = 'POSTED'
              AND CAST(e.date AS date) BETWEEN $2 AND $3
            GROUP BY e.id HAVING SUM(l.debit) <> SUM(l.credit)) u`,
        [tenantId, from, to],
      ),
      unmatchedBankLines: await one(
        m,
        `SELECT COUNT(*) AS n FROM fin_bank_statement_lines b
          WHERE b.tenant_id = $1 AND b.txn_date BETWEEN $2 AND $3
            AND b.matched_journal_line_id IS NULL AND b.created_journal_entry_id IS NULL`,
        [tenantId, from, to],
      ),
      undepreciatedAssets: depreciation
        ? await one(
            m,
            `SELECT COUNT(*) AS n FROM fin_fixed_assets a
              WHERE a.tenant_id = $1 AND a.status = 'ACTIVE' AND a.acquisition_date <= $2
                AND a.next_period_index <= $3`,
            [tenantId, to, depreciation.year * 12 + (depreciation.month - 1)],
          )
        : 0,
      draftSalesInvoices: await this.draftInvoices(m, tenantId, from, to, 'SALE'),
      draftPurchaseInvoices: await this.draftInvoices(m, tenantId, from, to, 'PURCHASE'),
      unreconciledCheques: await one(
        m,
        `SELECT COUNT(*) AS n FROM fin_cheques c
          WHERE c.tenant_id = $1 AND c.due_date BETWEEN $2 AND $3
            AND c.status IN ('registered', 'delivered', 'deposited')`,
        [tenantId, from, to],
      ),
    }));
  }

  private async draftInvoices(
    m: EntityManager,
    tenantId: string,
    from: string,
    to: string,
    direction: 'SALE' | 'PURCHASE',
  ): Promise<number> {
    const rows: Array<{ n: string }> = await m.query(
      `SELECT COUNT(*) AS n FROM invoices i
        WHERE i.tenant_id = $1 AND i.status = 'DRAFT' AND i.direction = $4
          AND CAST(i."createdAt" AS date) BETWEEN $2 AND $3`,
      [tenantId, from, to, direction],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Active (not unlocked) period locks of the tenant. */
  async activeLocks(tenantId: string, manager?: EntityManager): Promise<ActiveLockRow[]> {
    return this.scope.within(tenantId, manager, (m) =>
      m.query(
        `SELECT to_char(period_start, 'YYYY-MM-DD') AS "periodStart",
                to_char(period_end, 'YYYY-MM-DD') AS "periodEnd"
           FROM fin_period_locks WHERE tenant_id = $1 AND unlocked_at IS NULL`,
        [tenantId],
      ),
    );
  }
}
