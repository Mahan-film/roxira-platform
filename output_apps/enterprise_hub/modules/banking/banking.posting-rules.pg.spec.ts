/**
 * Real PostgreSQL verification (`roxira_app`, NOSUPERUSER NOBYPASSRLS, FORCE RLS) for
 * BankingService & ReconService posting-rules adoption (#366).
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55458 npx jest modules/banking/banking.posting-rules.pg.spec.ts --runInBand
 */
import 'reflect-metadata';
import { AccountLevel, AccountType } from '../accounting/enums/accounting.enum';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { CurrencyService } from '../currency/services/currency.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { BankAccountEntity } from './entities/bank-account.entity';
import { BankStatementLineEntity } from './entities/bank-statement-line.entity';
import { BankCode } from './enums/banking.enum';
import { ReconRepository } from './recon/recon.repository';
import { ReconService } from './recon/recon.service';
import { BankingRepository } from './repositories/banking.repository';
import { BankingService } from './services/banking.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';

const currencyStub = {
  convert: (value: number) => value,
  round: (value: number) => value,
} as unknown as CurrencyService;

describePg('Banking & Recon posting rules on PostgreSQL (roxira_app)', () => {
  let testDb: TestDatabaseContext;
  let accounting: AccountingService;
  let postingRules: PostingRulesService;
  let banking: BankingService;
  let recon: ReconService;
  let reconRepo: ReconRepository;
  let bankAccountId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase('banking_pr');
    accounting = new AccountingService(new AccountingRepository(testDb.scope), currencyStub);
    postingRules = new PostingRulesService(new PostingRulesRepository(testDb.scope), accounting);
    const bankingRepo = new BankingRepository(
      testDb.app.getRepository(BankAccountEntity),
      testDb.app.getRepository(BankStatementLineEntity),
      testDb.app,
      testDb.scope,
    );
    banking = new BankingService(bankingRepo, accounting, postingRules);
    reconRepo = new ReconRepository(testDb.app, testDb.scope);
    recon = new ReconService(reconRepo, banking, accounting, postingRules);

    for (const tenantId of [T1, T2]) {
      const existing = new Set((await accounting.listAccounts(tenantId)).map((a) => a.code));
      for (const acc of [
        { code: '1190', name: 'بانک ملت تست', accountType: AccountType.ASSET },
        { code: '5190', name: 'کارمزد تست', accountType: AccountType.EXPENSE },
        { code: '5191', name: 'کارمزد اصلاحی', accountType: AccountType.EXPENSE },
      ]) {
        if (!existing.has(acc.code)) {
          await accounting.createAccount(tenantId, { ...acc, level: AccountLevel.MOEIN } as never);
        }
      }
    }
    const ledger = (await accounting.listAccounts(T1)).find((a) => a.code === '1190')!;
    const acc = await banking.createAccount(T1, {
      name: 'ملت تست',
      bankCode: BankCode.MELLAT,
      accountNumber: '99887766',
      ledgerAccountId: ledger.id,
      openingBalance: 1_000_000,
    } as never);
    bankAccountId = acc.id;
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  }, 60_000);

  it('posts manual bank lines and recon drafts via posting_rules under roxira_app RLS without duplicate vouchers on replay', async () => {
    const [roleRow] = await testDb.app.query(
      'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(roleRow.current_user).toBe('roxira_app');
    expect(roleRow.rolsuper).toBe(false);
    expect(roleRow.rolbypassrls).toBe(false);

    const [lineId] = await banking.importStatementLines(T1, bankAccountId, [
      {
        txnDate: '2026-06-01',
        description: 'کارمزد حواله',
        withdrawal: 25_000,
        deposit: 0,
        balance: null,
        reference: 'TR-1',
        dedupeKey: 'pr-test-line-1',
      },
    ]);

    const first = await banking.createEntryFromLine(T1, lineId, {
      counterAccountCode: '5190',
      idempotencyKey: 'bank-line-key-1',
    });
    expect(first.createdJournalEntryId).not.toBeNull();

    // Replay same statement line: returns identical journal entry id and leaves source row intact
    const second = await banking.createEntryFromLine(T1, lineId, {
      counterAccountCode: '5190',
      idempotencyKey: 'bank-line-key-1',
    });
    expect(second.createdJournalEntryId).toBe(first.createdJournalEntryId);

    const [{ cnt }] = await testDb.rawQuery<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM fin_journal_entries WHERE tenant_id = $1 AND entry_number LIKE 'BNK-' || $2 || '%'`,
      [T1, lineId],
    );
    expect(cnt).toBe(1);

    // Cross-tenant isolation under FORCE RLS: T2 cannot access T1 line
    await expect(
      banking.createEntryFromLine(T2, lineId, { counterAccountCode: '5190' }),
    ).rejects.toThrow();

    // Recon draft post + reversal via postingRules
    const session = await reconRepo.createSession(T1, {
      bankAccountId,
      fileName: 's.csv',
      sha256: 'a'.repeat(64),
      kind: 'csv',
      fileData: Buffer.from('x'),
      createdBy: 'u1',
    });
    const [itemId] = await reconRepo.runInTransaction(
      (manager) =>
        reconRepo.insertItems(
          T1,
          [
            {
              sessionId: session.id,
              bankAccountId,
              lineNo: 1,
              txnDate: '2026-06-02',
              txnTime: null,
              description: 'کارمزد پیامک',
              withdrawal: 100_000n,
              deposit: 0n,
              balance: null,
              reference: null,
              chequeNo: null,
              sayadId: null,
              dedupeKey: 'rcn-1',
              category: 'sms_fee',
              personType: 'unknown',
              counterparty: null,
              confidence: 1,
              source: 'fee_rule',
              counterAccountCode: '5190',
            },
          ],
          manager,
        ),
      T1,
    );
    const draft = (await reconRepo.insertDraft(T1, {
      sessionId: session.id,
      itemId,
      bankAccountId,
      entryDate: '2026-06-02',
      description: 'کارمزد پیامک',
      amount: 100_000n,
      direction: 'out',
      counterAccountCode: '5190',
      category: 'sms_fee',
      auto: false,
      createdBy: 'u1',
    }))!;

    const approved = await recon.approveDrafts(T1, 'approver', [draft.id]);
    expect(approved[0].status).toBe('posted');
    const sourceRow = await postingRules.findSource(T1, 'bank_recon_draft', String(draft.id), 'bank.payment');
    expect(sourceRow?.entryId).toBe(approved[0].journalEntryId);

    const reversed = await recon.reverseDraft(T1, 'approver', draft.id, 'اصلاح حساب');
    expect(reversed.status).toBe('reversed');
    expect(reversed.reversalEntryId).not.toBeNull();
  });
});
