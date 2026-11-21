import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { EntityManager } from 'typeorm';
import { AccountType } from '../../accounting/enums/accounting.enum';
import { minorToDecimal } from '../../accounting/money';
import { AccountingService } from '../../accounting/services/accounting.service';
import { decideRoleAccount } from '../../accounting/services/role-account-resolver';
import { PAYABLE_ACCOUNT, RECEIVABLE_ACCOUNT } from '../../invoicing/constants/suite-events.constants';
import { PostingRuleError } from '../../posting_rules/domain/posting-error';
import { PostingRulesService } from '../../posting_rules/services/posting-rules.service';
import { TreasuryDocKind } from '../enums/treasury.enum';
import { TREASURY_ACCOUNT_DEFINITIONS } from '../constants/treasury.constants';
import {
  AdvanceAllocationInput,
  DocumentPostingInput,
  TreasuryLine,
  buildAdvanceAllocationLines,
  buildDocumentLines,
} from './treasury-lines';
import { PostingContext, TreasuryPostingPort } from './treasury-posting.port';

/**
 * Posts treasury documents straight to the ledger through `AccountingService.createJournalEntry`.
 * The money side is the fund account the document chose. The party side (receivable on a receipt,
 * payable on a payment) is resolved the way invoices do: the tenant's tenant-wide posting-role
 * mapping first, else the tenant's own trade receivable / payable account found by name in its
 * chart (1201 / 2101 on the default-pack chart, 1020 / 2010 on iran-trading). Never a hard-coded
 * code: with no mapping and no such account the posting is refused (`UNMAPPED_ROLE`). Advance and
 * write-off accounts are still created per tenant (`TREASURY_ACCOUNT_DEFINITIONS`).
 */
@Injectable()
export class TreasuryLedgerPostingAdapter implements TreasuryPostingPort {
  constructor(
    private readonly accountingService: AccountingService,
    private readonly postingRules: PostingRulesService,
  ) {}

  async postDocument(
    tenantId: string,
    context: PostingContext,
    input: DocumentPostingInput,
    manager: EntityManager,
  ): Promise<number> {
    const partyAccount = await this.partyAccount(tenantId, input.kind, manager);
    return this.post(tenantId, context, 'doc', buildDocumentLines(input, partyAccount), manager);
  }

  async postAdvanceAllocation(
    tenantId: string,
    context: PostingContext,
    input: AdvanceAllocationInput,
    manager: EntityManager,
  ): Promise<number> {
    const partyAccount = await this.partyAccount(tenantId, input.kind, manager);
    return this.post(tenantId, context, 'adv', buildAdvanceAllocationLines(input, partyAccount), manager);
  }

  /** Receivable (receipt) or payable (payment) account of the tenant: role mapping, else chart name match. */
  private async partyAccount(tenantId: string, kind: TreasuryDocKind, manager: EntityManager): Promise<string> {
    const receipt = kind === TreasuryDocKind.RECEIPT;
    const role = receipt ? 'receivable' : 'payable';
    const mapped = await this.postingRules.mappedAccountForRole(tenantId, role, manager);
    if (mapped) return mapped;
    const spec = receipt ? RECEIVABLE_ACCOUNT : PAYABLE_ACCOUNT;
    const decision = decideRoleAccount(await this.accountingService.listAccounts(tenantId), spec);
    if (decision.action === 'use') return decision.code;
    throw new PostingRuleError(
      'UNMAPPED_ROLE',
      `برای نقش «${receipt ? 'حساب‌های دریافتنی' : 'حساب‌های پرداختنی'}» در سند ${receipt ? 'دریافت' : 'پرداخت'} حسابی تعیین نشده و در دفتر کل سازمان هم یافت نشد؛ از تنظیمات ثبت خودکار حساب را انتخاب کنید.`,
    );
  }

  private async post(
    tenantId: string,
    context: PostingContext,
    marker: string,
    lines: TreasuryLine[],
    manager: EntityManager,
  ): Promise<number> {
    await this.ensureAccounts(tenantId);
    const entry = await this.accountingService.createJournalEntry(
      tenantId,
      {
        entryNumber: `TRS-${context.docNumber}-${marker}-${randomUUID().slice(0, 8)}`,
        date: `${context.date}T00:00:00.000Z`,
        description: context.description,
        lines: lines.map((l) => ({
          accountCode: l.accountCode,
          debit: minorToDecimal(l.debit),
          credit: minorToDecimal(l.credit),
          partyCode: l.partyCode,
        })),
      },
      manager,
      { isSystem: true },
    );
    return entry.id;
  }

  /** Same approach as the cheques module: checked against the live chart on every call. */
  private async ensureAccounts(tenantId: string): Promise<void> {
    const existing = new Set((await this.accountingService.listAccounts(tenantId)).map((a) => a.code));
    for (const definition of TREASURY_ACCOUNT_DEFINITIONS) {
      if (existing.has(definition.code)) continue;
      try {
        await this.accountingService.createAccount(tenantId, {
          code: definition.code,
          name: definition.name,
          accountType: definition.accountType as AccountType,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
      }
    }
  }
}
