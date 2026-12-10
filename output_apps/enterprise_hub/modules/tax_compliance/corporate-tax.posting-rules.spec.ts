import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AccountLevel, AccountType } from '../accounting/enums/accounting.enum';
import { AccountingService } from '../accounting/services/accounting.service';
import { StatutoryRepository } from '../hr/statutory/statutory.repository';
import { PostingRuleError } from '../posting_rules/domain/posting-error';
import { PostingRulesModule } from '../posting_rules/posting-rules.module';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { legacyCorporateTaxLines } from './__fixtures__/legacy-corporate-tax-voucher';
import { CorporateTaxPreviewDto } from './dto/corporate-tax-preview.dto';
import { CorporateTaxService } from './services/corporate-tax.service';
import { TaxComplianceModule } from './tax-compliance.module';

const row = (key: string, value: string) => ({
  paramKey: key,
  value,
  effectiveFrom: '2026-03-21',
  version: 1,
  source: 'test',
  verified: false,
  tenantId: null,
});

const RATES = [
  row('corporate_tax_rate', '0.25'),
  row('corporate_tax_effective_floor', '0.1'),
];

const dto = (over: Partial<CorporateTaxPreviewDto> = {}): CorporateTaxPreviewDto => ({
  fiscalYear: 1405,
  accountingProfit: '1000000000',
  nonDeductibleAdditions: '0',
  exemptIncomeAndDeductions: '0',
  lossesBroughtForward: '0',
  ...over,
});

function buildWithEngine(
  mappings: Array<{ docType: string; role: string; accountCode: string }> = [],
) {
  const statutory = { findForYear: jest.fn().mockResolvedValue(RATES) };
  const repo = {
    listMappings: jest.fn().mockResolvedValue(mappings),
    listAllMappings: jest.fn().mockResolvedValue(mappings),
    findSource: jest.fn(),
  };
  const createJournalEntry = jest.fn();
  const accounting = {
    listAccounts: jest.fn().mockResolvedValue([
      { id: 1, code: '5220', name: 'هزینه مالیات بر درآمد', accountType: AccountType.EXPENSE, level: AccountLevel.MOEIN },
      { id: 2, code: '2021', name: 'مالیات بر درآمد پرداختنی', accountType: AccountType.LIABILITY, level: AccountLevel.MOEIN },
      { id: 3, code: '5299', name: 'هزینه مالیات سفارشی', accountType: AccountType.EXPENSE, level: AccountLevel.MOEIN },
      { id: 4, code: '2099', name: 'ذخیره مالیات سفارشی', accountType: AccountType.LIABILITY, level: AccountLevel.MOEIN },
    ]),
    createJournalEntry,
  };
  const postingRules = new PostingRulesService(
    repo as unknown as PostingRulesRepository,
    accounting as unknown as AccountingService,
  );
  const proposeSpy = jest.spyOn(postingRules, 'propose');
  const postSpy = jest.spyOn(postingRules, 'post');
  const service = new CorporateTaxService(
    statutory as unknown as StatutoryRepository,
    undefined,
    postingRules,
  );
  return { service, proposeSpy, postSpy, createJournalEntry };
}

describe('corporate tax provision posting rules parity (#364)', () => {
  it('TaxComplianceModule imports PostingRulesModule', () => {
    const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, TaxComplianceModule) as unknown[];
    expect(imports).toContain(PostingRulesModule);
  });

  it('produces identical proposal lines to legacy code when explicit codes are passed (posted: false)', async () => {
    const { service, proposeSpy, postSpy, createJournalEntry } = buildWithEngine();
    const preview = await service.preview(
      'tenant-a',
      dto({ expenseAccountCode: '5299', payableAccountCode: '2099' }),
    );
    const legacy = legacyCorporateTaxLines(25_000_000_000n, '5299', '2099');

    expect(preview.voucher.posted).toBe(false);
    expect(preview.voucher.lines).toEqual(legacy);
    expect(proposeSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).not.toHaveBeenCalled();
    expect(createJournalEntry).not.toHaveBeenCalled();
  });

  it('falls back to template defaults (5220 / 2021) when caller codes and tenant mappings are absent', async () => {
    const { service, postSpy } = buildWithEngine();
    const preview = await service.preview('tenant-a', dto());

    expect(preview.voucher.posted).toBe(false);
    expect(preview.voucher.lines).toEqual([
      {
        accountCode: '5220',
        debit: '250000000.00',
        credit: '0.00',
        description: 'هزینه مالیات بر درآمد',
      },
      {
        accountCode: '2021',
        debit: '0.00',
        credit: '250000000.00',
        description: 'مالیات بر درآمد پرداختنی',
      },
    ]);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('uses tenant posting-role mappings when caller codes are omitted', async () => {
    const { service } = buildWithEngine([
      { docType: 'tax.provision', role: 'income_tax_expense', accountCode: '5299' },
      { docType: 'tax.provision', role: 'income_tax_payable', accountCode: '2099' },
    ]);
    const preview = await service.preview('tenant-a', dto());
    expect(preview.voucher.lines.map((l) => l.accountCode)).toEqual(['5299', '2099']);
  });

  it('refuses provision = 0 with the Persian EMPTY_VOUCHER message', async () => {
    const { service } = buildWithEngine();
    await expect(service.proposeProvision('tenant-a', 0n, 1405)).rejects.toMatchObject({
      code: 'EMPTY_VOUCHER',
      message: 'سند ذخیره مالیات بر درآمد مبلغی برای ثبت ندارد.',
    });
    try {
      await service.proposeProvision('tenant-a', 0n, 1405);
      fail('should throw PostingRuleError');
    } catch (error) {
      expect(error).toBeInstanceOf(PostingRuleError);
    }
  });
});
