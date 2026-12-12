import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AccountLevel, AccountType } from '../accounting/enums/accounting.enum';
import { CreateJournalEntryDto } from '../accounting/dto/create-journal-entry.dto';
import { AccountingService } from '../accounting/services/accounting.service';
import { buildProposal } from '../posting_rules/domain/posting-engine';
import { PostingRulesModule } from '../posting_rules/posting-rules.module';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { legacyBankingLines } from './__fixtures__/legacy-banking-posting';
import { BankingModule } from './banking.module';
import { BankAccountEntity } from './entities/bank-account.entity';
import { BankStatementLineEntity } from './entities/bank-statement-line.entity';
import { BankCode, MatchMethod } from './enums/banking.enum';
import { FakeReconRepository } from './recon/__fixtures__/fakes';
import { ReconService } from './recon/recon.service';
import { BankingRepository } from './repositories/banking.repository';
import { BankingService } from './services/banking.service';

const T1 = '11111111-1111-4111-8111-111111111111';

class InMemoryPostingRulesRepo {
  sources: Array<{
    tenantId: string;
    sourceType: string;
    sourceId: string;
    docType: string;
    entryId: number | null;
    entryNumber: string | null;
    reversalEntryId: number | null;
  }> = [];

  runInTransaction<T>(_tenantId: string, work: (m: EntityManager) => Promise<T>): Promise<T> {
    return work({} as EntityManager);
  }
  async listMappings() {
    return [];
  }
  async listAllMappings() {
    return [];
  }
  async findSource(tenantId: string, sourceType: string, sourceId: string, docType: string) {
    return (
      this.sources.find(
        (s) =>
          s.tenantId === tenantId &&
          s.sourceType === sourceType &&
          s.sourceId === sourceId &&
          s.docType === docType,
      ) ?? null
    );
  }
  async claimSource(tenantId: string, sourceType: string, sourceId: string, docType: string) {
    if (await this.findSource(tenantId, sourceType, sourceId, docType)) {
      return false;
    }
    this.sources.push({
      tenantId,
      sourceType,
      sourceId,
      docType,
      entryId: null,
      entryNumber: null,
      reversalEntryId: null,
    });
    return true;
  }
  async attachEntry(
    tenantId: string,
    sourceType: string,
    sourceId: string,
    docType: string,
    entryId: number,
    entryNumber: string,
  ) {
    const s = await this.findSource(tenantId, sourceType, sourceId, docType);
    if (s) {
      s.entryId = entryId;
      s.entryNumber = entryNumber;
    }
  }
  async attachReversal(
    tenantId: string,
    sourceType: string,
    sourceId: string,
    docType: string,
    reversalEntryId: number,
  ) {
    const s = await this.findSource(tenantId, sourceType, sourceId, docType);
    if (s) {
      s.reversalEntryId = reversalEntryId;
    }
  }
}

class InMemoryAccounting {
  accounts = [
    { id: 1, tenantId: T1, code: '1010', name: 'بانک', accountType: AccountType.ASSET, level: AccountLevel.MOEIN },
    { id: 2, tenantId: T1, code: '5030', name: 'کارمزد', accountType: AccountType.EXPENSE, level: AccountLevel.MOEIN },
    { id: 3, tenantId: T1, code: '1020', name: 'دریافتنی', accountType: AccountType.ASSET, level: AccountLevel.MOEIN },
    { id: 4, tenantId: T1, code: '5090', name: 'هزینه صحیح', accountType: AccountType.EXPENSE, level: AccountLevel.MOEIN },
  ];
  entries: Array<{
    id: number;
    tenantId: string;
    entryNumber: string;
    date: string;
    description: string;
    lines: Array<{ id: number; accountId: number; accountCode: string; debit: string; credit: string }>;
  }> = [];
  seq = 100;
  lineSeq = 1000;

  async listAccounts(tenantId: string) {
    return this.accounts.filter((a) => a.tenantId === tenantId);
  }
  async findAccountById(tenantId: string, id: number) {
    return this.accounts.find((a) => a.tenantId === tenantId && a.id === id) ?? null;
  }
  async createJournalEntry(tenantId: string, dto: CreateJournalEntryDto) {
    if (this.entries.some((e) => e.tenantId === tenantId && e.entryNumber === dto.entryNumber)) {
      throw new ConflictException('duplicate entryNumber');
    }
    const id = ++this.seq;
    const lines = dto.lines.map((l) => {
      const account = this.accounts.find((a) => a.tenantId === tenantId && a.code === l.accountCode)!;
      return {
        id: ++this.lineSeq,
        accountId: account.id,
        accountCode: account.code,
        debit: String(l.debit ?? '0'),
        credit: String(l.credit ?? '0'),
      };
    });
    this.entries.push({
      id,
      tenantId,
      entryNumber: dto.entryNumber ?? `JV-${id}`,
      date: dto.date ?? '2026-06-01',
      description: dto.description,
      lines,
    });
    return { id, entryNumber: dto.entryNumber ?? `JV-${id}`, lines };
  }
  async findOneJournalEntry(tenantId: string, id: number) {
    const found = this.entries.find((e) => e.tenantId === tenantId && e.id === id);
    if (!found) throw new NotFoundException(`entry ${id} not found`);
    return found;
  }
  async reverseJournalEntry(tenantId: string, id: number) {
    const orig = await this.findOneJournalEntry(tenantId, id);
    const revId = ++this.seq;
    this.entries.push({
      id: revId,
      tenantId,
      entryNumber: `${orig.entryNumber}-REV`,
      date: orig.date,
      description: `برگشت ${orig.description}`,
      lines: orig.lines.map((l) => ({
        id: ++this.lineSeq,
        accountId: l.accountId,
        accountCode: l.accountCode,
        debit: l.credit,
        credit: l.debit,
      })),
    });
    return { id: revId, entryNumber: `${orig.entryNumber}-REV` };
  }
  async listLedgerLines(tenantId: string, accountId: number) {
    return this.entries
      .filter((e) => e.tenantId === tenantId)
      .flatMap((e) =>
        e.lines
          .filter((l) => l.accountId === accountId)
          .map((l) => ({
            id: l.id,
            journalEntryId: e.id,
            entryNumber: e.entryNumber,
            date: new Date(`${e.date}T00:00:00Z`),
            description: e.description,
            entryDescription: e.description,
            debit: Number(l.debit),
            credit: Number(l.credit),
          })),
      );
  }
}

describe('banking & recon posting rules parity (#366)', () => {
  it('BankingModule imports PostingRulesModule', () => {
    const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, BankingModule) as unknown[];
    expect(imports).toContain(PostingRulesModule);
  });

  it('old-vs-new: bank.receipt and bank.payment match legacy lines with and without partyCode', () => {
    for (const [dir, docType] of [
      ['in', 'bank.receipt'],
      ['out', 'bank.payment'],
    ] as const) {
      for (const amount of [25_000, '123456.78', 5_000_000]) {
        const legacy = legacyBankingLines(dir, '1010', '5030', amount);
        const withoutParty = buildProposal({
          docType,
          amounts: { amount: legacy.find((l) => l.debit > 0n)!.debit },
          overrides: { bank: '1010', counter: '5030' },
        });
        expect(
          withoutParty.lines.map((l) => ({ accountCode: l.accountCode, debit: l.debit, credit: l.credit })),
        ).toEqual(legacy);
        expect(withoutParty.lines.every((l) => l.partyCode === undefined)).toBe(true);

        const withParty = buildProposal({
          docType,
          amounts: { amount: legacy.find((l) => l.debit > 0n)!.debit },
          overrides: { bank: '1010', counter: '5030' },
          partyCode: 'P-100',
        });
        expect(
          withParty.lines.map((l) => ({ accountCode: l.accountCode, debit: l.debit, credit: l.credit })),
        ).toEqual(legacy);
        const counterLine = withParty.lines.find((l) => l.accountCode === '5030')!;
        expect(counterLine.partyCode).toBe('P-100');
      }
    }
  });

  it('BankingService.createEntryFromLine returns existing journal entry on replay without throwing bank-line-not-found', async () => {
    const account: BankAccountEntity = {
      id: 1,
      tenantId: T1,
      name: 'جاری',
      bankCode: BankCode.MELLAT,
      accountNumber: '111',
      iban: null,
      ledgerAccountId: 1,
      currency: 'IRR',
      openingBalance: 0,
      createdAt: new Date(),
    } as BankAccountEntity;
    const stmtLines: BankStatementLineEntity[] = [
      {
        id: 10,
        tenantId: T1,
        bankAccountId: 1,
        txnDate: '2026-06-01',
        description: 'واریز مشتری',
        withdrawal: 0,
        deposit: 500_000,
        balance: null,
        reference: 'REF-1',
        dedupeKey: 'k1',
        matchedJournalLineId: null,
        matchMethod: null,
        matchedAt: null,
        createdJournalEntryId: null,
        createdAt: new Date(),
      } as BankStatementLineEntity,
      {
        id: 11,
        tenantId: T1,
        bankAccountId: 1,
        txnDate: '2026-06-01',
        description: 'واریز با کلید تکراری',
        withdrawal: 0,
        deposit: 500_000,
        balance: null,
        reference: null,
        dedupeKey: 'k2',
        matchedJournalLineId: null,
        matchMethod: null,
        matchedAt: null,
        createdJournalEntryId: null,
        createdAt: new Date(),
      } as BankStatementLineEntity,
    ];

    const bankingRepo = {
      findAccount: jest.fn(async (_t: string, id: number) => (id === 1 ? account : null)),
      findLine: jest.fn(async (_t: string, id: number) => stmtLines.find((l) => l.id === id) ?? null),
      setMatch: jest.fn(async (_t: string, lineId: number, jlId: number, method: MatchMethod, entryId: number | null) => {
        const target = stmtLines.find((l) => l.id === lineId);
        if (!target) return false;
        target.matchedJournalLineId = jlId;
        target.matchMethod = method;
        target.createdJournalEntryId = entryId;
        return true;
      }),
      runInTransaction: jest.fn(async (work: (m: EntityManager) => Promise<unknown>) => work({} as EntityManager)),
    };
    const accounting = new InMemoryAccounting();
    const prRepo = new InMemoryPostingRulesRepo();
    const postingRules = new PostingRulesService(
      prRepo as unknown as PostingRulesRepository,
      accounting as unknown as AccountingService,
    );
    const service = new BankingService(
      bankingRepo as unknown as BankingRepository,
      accounting as unknown as AccountingService,
      postingRules,
    );

    const first = await service.createEntryFromLine(T1, 10, {
      counterAccountCode: '1020',
      partyCode: 'C-1',
      idempotencyKey: 'idem-same-key',
    });
    expect(first.createdJournalEntryId).toBe(101);

    // Same idempotencyKey replayed on unmatched line -> engine returns lines:[], service finds bankLine from existing entry
    const replaySameKey = await service.createEntryFromLine(T1, 11, {
      counterAccountCode: '1020',
      idempotencyKey: 'idem-same-key',
    });
    expect(replaySameKey.createdJournalEntryId).toBe(101);
    expect(replaySameKey.matchedJournalLineId).toBe(first.matchedJournalLineId);
    expect(accounting.entries).toHaveLength(1);
  });

  it('ReconService replay runs insertMatch/updateItem/audit, and counter correction on reopened draft reverses stale voucher first', async () => {
    const repo = new FakeReconRepository();
    const accounting = new InMemoryAccounting();
    const prRepo = new InMemoryPostingRulesRepo();
    const postingRules = new PostingRulesService(
      prRepo as unknown as PostingRulesRepository,
      accounting as unknown as AccountingService,
    );
    const banking = {
      listAccounts: async () => [
        { id: 1, name: 'ملت', bankCode: 'mellat', accountNumber: '1', iban: null, ledgerAccountId: 1, ledgerAccountCode: '1010', openingBalance: 0 },
      ],
    };
    const recon = new ReconService(
      repo as never,
      banking as never,
      accounting as unknown as AccountingService,
      postingRules,
    );

    const itemId = (await repo.insertItems(T1, [{
      sessionId: 1, bankAccountId: 1, lineNo: 1, txnDate: '2026-06-01', txnTime: null,
      description: 'کارمزد', withdrawal: 350_000n, deposit: 0n, balance: null,
      reference: null, chequeNo: null, sayadId: null, dedupeKey: 'd1',
      category: 'bank_fee', personType: null, counterparty: null, confidence: 1,
      source: 'fee_rule', counterAccountCode: '5030',
    }]))[0];
    const draft = (await repo.insertDraft(T1, {
      sessionId: 1, itemId, bankAccountId: 1, entryDate: '2026-06-01',
      description: 'کارمزد', amount: 350_000n, direction: 'out',
      counterAccountCode: '5030', category: 'bank_fee', auto: false, createdBy: 'u1',
    }))!;

    // Simulate source already posted earlier before match/item/audit ran -> replay branch must still match+update+audit
    await postingRules.post(T1, {
      docType: 'bank.payment',
      sourceType: 'bank_recon_draft',
      sourceId: String(draft.id),
      date: draft.entry_date,
      entryNumber: `RCN-${draft.id}`,
      description: draft.description,
      amounts: { amount: 35_000_000n },
      overrides: { bank: '1010', counter: '5030' },
    });

    const approved = await recon.approveDrafts(T1, 'approver', [draft.id]);
    expect(approved[0]).toMatchObject({ id: draft.id, status: 'posted', journalEntryId: 101 });
    expect(repo.matches).toHaveLength(1);
    expect(repo.items[0].status).toBe('matched');
    expect(repo.auditLog.some((a) => a.action === 'draft.post' && a.details.replayed === true)).toBe(true);

    // Reopen draft with corrected counter account (5090 instead of 5030) -> must reverse stale voucher first, never replay 5030
    repo.matches = [];
    repo.items[0].status = 'open';
    await repo.updateDraft(T1, draft.id, { status: 'draft', counter_account_code: '5090' });

    const reposted = await recon.approveDrafts(T1, 'approver', [draft.id]);
    expect(reposted[0].status).toBe('posted');
    expect(reposted[0].journalEntryId).not.toBe(101);
    // Original entry (101), reversal of 101 (102), and corrected entry (103) all recorded cleanly
    expect(accounting.entries.map((e) => e.id)).toEqual([101, 102, 103]);
    expect(accounting.entries[2].lines.some((l) => l.accountCode === '5090')).toBe(true);
  });
});
