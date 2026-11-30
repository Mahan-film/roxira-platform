/**
 * Treasury party accounts through posting roles (#1607), on a REAL PostgreSQL as a non-superuser
 * role: on the M1-like chart (receivable 1201, payable 2101, no 1020 / 2010) a receipt credits 1201
 * and a payment debits 2101, an unmapped role is refused, a tenant mapping wins, tenants are isolated.
 *
 * Opt-in like the other pg specs: skipped unless ROXIRA_TEST_PG_HOST is set. Each run creates and
 * drops its own database and role. Optional: ROXIRA_TEST_PG_USER, ROXIRA_TEST_PG_PORT, ROXIRA_TEST_PG_PASSWORD.
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55460 npx jest modules/treasury/treasury-posting-roles.pg.spec.ts
 */
import 'reflect-metadata';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { TenantScope } from '../access/services/tenant-scope';
import { AccountType } from '../accounting/enums/accounting.enum';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { ChequesRepository } from '../cheques/repositories/cheques.repository';
import { ChequesService } from '../cheques/services/cheques.service';
import { CurrencyService } from '../currency/services/currency.service';
import { InvoiceDirection } from '../invoicing/enums/invoice-kind.enum';
import { InvoiceStatus } from '../invoicing/enums/invoice-status.enum';
import { TreasuryDocKind, TreasuryMethod, TreasuryPartyType } from './enums/treasury.enum';
import { TreasuryLedgerPostingAdapter } from './posting/treasury-ledger-posting.adapter';
import { TreasuryRepository } from './repositories/treasury.repository';
import { TreasuryService } from './services/treasury.service';
import { noopDimensionService } from '../accounting/testing/noop-dimension-service';

const HOST = process.env.ROXIRA_TEST_PG_HOST;
const describePg = HOST ? describe : describe.skip;
const OWNER = process.env.ROXIRA_TEST_PG_USER ?? 'postgres';
const OWNER_PW = process.env.ROXIRA_TEST_PG_PASSWORD;
const PORT = Number(process.env.ROXIRA_TEST_PG_PORT ?? 5432);
const APP_PW = 'treasury-roles-app-test';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const T3 = '33333333-3333-4333-8333-333333333333';
const INV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TABLES = ['fin_treasury_settings', 'fin_treasury_documents', 'fin_treasury_document_lines', 'fin_treasury_allocations'];

const options = (database: string, username = OWNER, password = OWNER_PW) => ({
  type: 'postgres' as const,
  host: HOST,
  port: PORT,
  username,
  password,
  database,
  entities: [path.join(__dirname, '../**/*.entity.ts')],
  migrations: [path.join(__dirname, '../../migrations/*.ts')],
  migrationsTransactionMode: 'each' as const,
  synchronize: false,
  logging: false,
});

const invoices: Record<string, { number: string; payable: number }> = {
  [INV_A]: { number: 'F-1', payable: 1000 },
  [INV_B]: { number: 'F-2', payable: 500 },
};
const invoicing = {
  findOne: async (_t: string, id: string) => ({
    id,
    taxInvoiceNumber: invoices[id].number,
    finalPayable: invoices[id].payable,
    direction: InvoiceDirection.SALE,
    status: InvoiceStatus.ISSUED,
  }),
};

describePg('Treasury posting roles on PostgreSQL (non-superuser)', () => {
  const db = `rx_trsroles_${process.pid}_${Date.now()}`;
  const role = `rx_trsr_app_${process.pid}`;
  let admin: DataSource;
  let owner: DataSource;
  let app: DataSource;
  let accounting: AccountingService;
  let postingRules: PostingRulesService;
  let service: TreasuryService;

  const dto = (over: Record<string, unknown>) =>
    ({
      kind: TreasuryDocKind.RECEIPT,
      partyType: TreasuryPartyType.CUSTOMER,
      partyCode: 'C1',
      partyName: 'مشتری ۱',
      docDate: '2026-11-04',
      methods: [{ method: TreasuryMethod.CASH, amount: '700' }],
      ...over,
    }) as never;

  const ensure = async (tenantId: string, code: string, name: string, accountType: AccountType) => {
    try {
      await accounting.createAccount(tenantId, { code, name, accountType } as never);
    } catch (e) {
      if ((e as Error).constructor.name !== 'ConflictException') throw e;
    }
  };

  /** Net ledger position (debit - credit) of an account in rials; optionally for one party. */
  const balance = async (tenantId: string, account: string, party?: string): Promise<number> => {
    const rows = await app.transaction(async (m) => {
      await TenantScope.bind(m, tenantId);
      return m.query(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0)::float AS bal
           FROM fin_journal_entry_lines l JOIN fin_chart_of_accounts a ON a.id = l.account_id
          WHERE a.code = $1 AND ($2::text IS NULL OR l.party_code = $2)`,
        [account, party ?? null],
      );
    });
    return Number(rows[0].bal);
  };

  const documentCount = async (tenantId: string): Promise<number> => {
    const rows = await app.transaction(async (m) => {
      await TenantScope.bind(m, tenantId);
      return m.query(`SELECT count(*)::int AS n FROM fin_treasury_documents`);
    });
    return rows[0].n;
  };

  beforeAll(async () => {
    admin = await new DataSource({ ...options('postgres'), entities: [], migrations: [] }).initialize();
    await admin.query(`CREATE DATABASE "${db}"`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${APP_PW}'`);
    owner = await new DataSource(options(db)).initialize();
    await owner.runMigrations();
    await owner.query(`GRANT CONNECT ON DATABASE "${db}" TO ${role}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await owner.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    app = await new DataSource({ ...options(db, role, APP_PW), extra: { max: 8 } }).initialize();

    const scope = new TenantScope(app);
    const currencyStub = { convert: (v: number) => v, round: (v: number) => v } as unknown as CurrencyService;
    accounting = new AccountingService(new AccountingRepository(scope), currencyStub, undefined, undefined, noopDimensionService);
    postingRules = new PostingRulesService(new PostingRulesRepository(scope), accounting);
    for (const tenantId of [T1, T2, T3]) {
      await owner.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [tenantId, tenantId.slice(0, 8)]).catch(() => undefined);
    }
    // T1 and T2: the M1 fixture chart (e2e/fixtures/sample-company): receivable 1201, payable 2101,
    // notes receivable 1110 (not a trade balance); no 1020 and no 2010.
    for (const tenantId of [T1, T2]) {
      await ensure(tenantId, '1101', 'بانک ملت - جاری ریالی نمونه', AccountType.ASSET);
      await ensure(tenantId, '1110', 'اسناد دریافتنی نزد صندوق', AccountType.ASSET);
      await ensure(tenantId, '1201', 'حساب‌های دریافتنی تجاری', AccountType.ASSET);
      await ensure(tenantId, '2101', 'حساب‌های پرداختنی تجاری', AccountType.LIABILITY);
      await ensure(tenantId, '4101', 'فروش کالای بازرگانی', AccountType.REVENUE);
    }
    // T3: a chart with no receivable account at all (the default chart is seeded on first use; the
    // owner connection strips its receivables).
    await ensure(T3, '1101', 'بانک', AccountType.ASSET);
    await owner.query(`DELETE FROM fin_chart_of_accounts WHERE tenant_id = $1 AND name LIKE '%دریافتنی%'`, [T3]);
    service = new TreasuryService(
      new TreasuryRepository(scope),
      new TreasuryLedgerPostingAdapter(accounting, postingRules),
      { listAccounts: async () => [] } as never,
      new ChequesService(new ChequesRepository(scope), accounting, postingRules),
      invoicing as never,
    );
  }, 240_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    await admin?.query(`DROP ROLE IF EXISTS ${role}`);
    await admin?.destroy();
  });

  it('a receipt credits the chart receivable 1201 (with the party) and debits the chosen fund, never 1020', async () => {
    await accounting.createJournalEntry(T1, {
      entryNumber: 'INV-R1',
      date: '2026-11-01T00:00:00.000Z',
      description: 'فروش',
      lines: [
        { accountCode: '1201', debit: '1000.00', credit: '0.00', partyCode: 'C1' },
        { accountCode: '4101', debit: '0.00', credit: '1000.00' },
      ],
    } as never);
    await service.createDocument(T1, dto({ allocations: [{ invoiceId: INV_A, amount: '700' }] }));
    expect(await balance(T1, '1201', 'C1')).toBe(300);
    expect(await balance(T1, '1011')).toBe(700);
    expect(await balance(T1, '1020')).toBe(0);
  });

  it('a payment applied to a payable invoice debits 2101 with the party', async () => {
    await accounting.createJournalEntry(T1, {
      entryNumber: 'PUR-1',
      date: '2026-11-01T00:00:00.000Z',
      description: 'خرید',
      lines: [
        { accountCode: '4101', debit: '500.00', credit: '0.00' },
        { accountCode: '2101', debit: '0.00', credit: '500.00', partyCode: 'S2' },
      ],
    } as never);
    invoices[INV_B] = { number: 'P-1', payable: 500 };
    const purchasing = new TreasuryService(
      new TreasuryRepository(new TenantScope(app)),
      new TreasuryLedgerPostingAdapter(accounting, postingRules),
      { listAccounts: async () => [] } as never,
      new ChequesService(new ChequesRepository(new TenantScope(app)), accounting, postingRules),
      { findOne: async (_t: string, id: string) => ({ id, taxInvoiceNumber: 'P-1', finalPayable: 500, direction: InvoiceDirection.PURCHASE, status: InvoiceStatus.ISSUED }) } as never,
    );
    await purchasing.createDocument(
      T1,
      dto({
        kind: TreasuryDocKind.PAYMENT,
        partyType: TreasuryPartyType.SUPPLIER,
        partyCode: 'S2',
        partyName: 'تأمین‌کننده ۲',
        methods: [{ method: TreasuryMethod.CASH, amount: '500' }],
        allocations: [{ invoiceId: INV_B, amount: '500' }],
      }),
    );
    expect(await balance(T1, '2101', 'S2')).toBe(0);
    expect(await balance(T1, '2010')).toBe(0);
  });

  it('refuses a receipt when the tenant has no receivable account and no mapping, and writes nothing', async () => {
    await expect(service.createDocument(T3, dto({}))).rejects.toMatchObject({ code: 'UNMAPPED_ROLE' });
    expect(await documentCount(T3)).toBe(0);
    expect((await accounting.listAccounts(T3)).some((a) => a.name.includes('دریافتنی'))).toBe(false);
  });

  it('a tenant mapping wins over the chart and stays inside its tenant', async () => {
    await ensure(T2, '1202', 'حساب‌های دریافتنی ویژه', AccountType.ASSET);
    await postingRules.setMapping(T2, '*', 'receivable', '1202');
    await service.createDocument(T2, dto({ partyCode: 'C9', allocations: [{ invoiceId: INV_A, amount: '700' }] }));
    expect(await balance(T2, '1202', 'C9')).toBe(-700);
    expect(await balance(T2, '1201')).toBe(0);
    // T1 is unaffected by T2's mapping and sees none of T2's postings
    expect(await balance(T1, '1202')).toBe(0);
    expect(await balance(T1, '1201', 'C9')).toBe(0);
    expect(await documentCount(T2)).toBe(1);
  });
});
