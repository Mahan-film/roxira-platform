import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { minorToDecimal, parseMinor, scaledToDecimal } from '../../accounting/money';
import { CountryPackCls } from '../../country_packs/country-pack.context';
import { CountryPackRegistry } from '../../country_packs/country-pack.registry';
import { isoDate, jalaliMonthEnd } from '../../hr/services/jalali-period';
import { isValidStatutoryValue, StatutoryKey } from '../../hr/statutory/statutory-catalogue';
import { StatutoryRepository } from '../../hr/statutory/statutory.repository';
import { IRAN, resolveParameters } from '../../hr/statutory/statutory.service';
import {
  buildProposal,
  RoleAccounts,
  VoucherProposal,
} from '../../posting_rules/domain/posting-engine';
import { PostingRulesService } from '../../posting_rules/services/posting-rules.service';
import { CorporateTaxPreviewDto } from '../dto/corporate-tax-preview.dto';
import { TAX_PROVISION_DOC_TYPE } from '../posting/tax-provision-proposal';

export const CORPORATE_TAX_NOTES: readonly string[] = [
  'پیش‌نمایش است و هیچ سندی در دفتر کل ثبت نمی‌شود.',
  'نرخ مالیات، حداقل نرخ مؤثر ۱۰٪، مبنای آن، قواعد زیان انتقالی و زمان ذخیره در منابع قانونی مخزن نیست و unclear است (docs/tax/CORPORATE_TAX_WORKBENCH.md).',
  'نرخ‌ها فقط از پارامترهای قانونی خوانده می‌شوند؛ مقدار تأییدنشده با verified=false نشان داده می‌شود.',
];

export interface CorporateTaxParameterUse {
  key: StatutoryKey;
  value: string;
  effectiveFrom: string;
  version: number;
  source: string;
  verified: boolean;
}

export interface CorporateTaxPreview {
  status: 'preview';
  fiscalYear: number;
  currency: 'IRR';
  worksheet: Array<{ step: string; amount: string }>;
  taxableIncome: string;
  taxByRate: string;
  floorTax: string;
  provision: string;
  floorApplied: boolean;
  /** Provision / accounting profit as a 6-decimal string, or null when there is no profit. */
  effectiveRate: string | null;
  voucher: { posted: false; lines: Array<{ accountCode: string | null; debit: string; credit: string; description: string }> };
  parameters: CorporateTaxParameterUse[];
  notes: string[];
}

const RATE_SCALE = 1_000_000n;

/** amount (minor units) x rate (exact decimal string, <= 6 places), rounded half up. */
export function applyRate(amountMinor: bigint, rate: string): bigint {
  const [whole, fraction = ''] = rate.split('.');
  const scaled = BigInt(whole + fraction.padEnd(6, '0'));
  return (amountMinor * scaled + RATE_SCALE / 2n) / RATE_SCALE;
}

const KEYS = ['corporate_tax_rate', 'corporate_tax_effective_floor'] as const;

/** Provision computation for the corporate income tax workbench. Preview only, rates from the store. */
@Injectable()
export class CorporateTaxService {
  constructor(
    private readonly statutory: StatutoryRepository,
    @Optional() private readonly packRegistry?: CountryPackRegistry,
    @Optional() private readonly postingRules?: PostingRulesService,
  ) {}

  private async rates(
    tenantId: string,
    fiscalYear: number,
    countryCode?: string,
  ): Promise<CorporateTaxParameterUse[]> {
    const pack = countryCode && this.packRegistry
      ? this.packRegistry.resolve(countryCode)
      : CountryPackCls.current() ?? this.packRegistry?.resolve(countryCode);
    if (!pack && countryCode && countryCode !== IRAN) {
      throw new BadRequestException(`No country pack found for country ${countryCode}`);
    }
    const country = pack?.country ?? countryCode ?? IRAN;
    const rule = pack?.taxRules?.find((r) => r.kind === 'corporate_income_tax');
    const keys = (rule?.statutoryKeys as readonly string[] | undefined) ?? KEYS;

    const rows = await this.statutory.findForYear(tenantId, country, fiscalYear);
    const resolved = resolveParameters(rows, isoDate(jalaliMonthEnd(fiscalYear, 12)));
    return keys.map((key) => {
      const row = resolved.get(key as StatutoryKey);
      if (!row || !isValidStatutoryValue(key as StatutoryKey, row.value)) {
        throw new BadRequestException(
          `پارامتر قانونی «${key}» برای سال ${fiscalYear} تعریف نشده یا نامعتبر است؛ منبع قانونی تأییدشده لازم است.`,
        );
      }
      return {
        key: key as StatutoryKey,
        value: String(row.value),
        effectiveFrom: row.effectiveFrom.slice(0, 10),
        version: row.version,
        source: row.source,
        verified: row.verified,
      };
    });
  }

  /**
   * Builds a non-posted tax provision voucher proposal via the posting rules engine (`tax.provision`).
   * Caller-supplied codes act as overrides; omitted roles fall back to tenant mapping or defaults
   * (5220 / 2021). Refuses zero or negative provisions with PostingRuleError (`EMPTY_VOUCHER`).
   */
  async proposeProvision(
    tenantId: string,
    provision: bigint,
    fiscalYear: number,
    codes: { expenseAccountCode?: string; payableAccountCode?: string } = {},
  ): Promise<VoucherProposal> {
    const overrides: Partial<Record<'income_tax_expense' | 'income_tax_payable', string>> = {};
    if (codes.expenseAccountCode) {
      overrides.income_tax_expense = codes.expenseAccountCode;
    }
    if (codes.payableAccountCode) {
      overrides.income_tax_payable = codes.payableAccountCode;
    }
    const roleOverrides: RoleAccounts | undefined =
      Object.keys(overrides).length > 0 ? overrides : undefined;

    if (this.postingRules) {
      return this.postingRules.propose(tenantId, {
        docType: TAX_PROVISION_DOC_TYPE,
        sourceType: 'corporate_tax_preview',
        sourceId: String(fiscalYear),
        date: isoDate(jalaliMonthEnd(fiscalYear, 12)),
        description: 'ذخیره مالیات بر درآمد',
        amounts: { provision },
        ...(roleOverrides ? { overrides: roleOverrides } : {}),
      });
    }
    return buildProposal({
      docType: TAX_PROVISION_DOC_TYPE,
      amounts: { provision },
      ...(roleOverrides ? { overrides: roleOverrides } : {}),
    });
  }

  async preview(
    tenantId: string,
    dto: CorporateTaxPreviewDto,
    countryCode?: string,
  ): Promise<CorporateTaxPreview> {
    const parameters = await this.rates(tenantId, dto.fiscalYear, countryCode);
    const rate = parameters[0].value;
    const floor = parameters[1].value;
    const profit = parseMinor(dto.accountingProfit);
    const additions = parseMinor(dto.nonDeductibleAdditions);
    const deductions = parseMinor(dto.exemptIncomeAndDeductions);
    const losses = parseMinor(dto.lossesBroughtForward);

    const raw = profit + additions - deductions - losses;
    const taxable = raw > 0n ? raw : 0n;
    const byRate = applyRate(taxable, rate);
    const floorTax = applyRate(profit > 0n ? profit : 0n, floor);
    const provision = byRate > floorTax ? byRate : floorTax;
    const effective = profit > 0n ? ((provision * RATE_SCALE * 2n) / profit + 1n) / 2n : null;

    const lines =
      provision > 0n
        ? (
            await this.proposeProvision(tenantId, provision, dto.fiscalYear, {
              expenseAccountCode: dto.expenseAccountCode,
              payableAccountCode: dto.payableAccountCode,
            })
          ).lines.map((line) => ({
            accountCode: line.accountCode,
            debit: minorToDecimal(line.debit),
            credit: minorToDecimal(line.credit),
            description: line.description,
          }))
        : [];
    return {
      status: 'preview',
      fiscalYear: dto.fiscalYear,
      currency: 'IRR',
      worksheet: [
        { step: 'سود حسابداری قبل از مالیات', amount: minorToDecimal(profit) },
        { step: 'اضافات غیرقابل قبول', amount: minorToDecimal(additions) },
        { step: 'درآمد معاف و کسورات', amount: minorToDecimal(deductions) },
        { step: 'زیان انتقالی', amount: minorToDecimal(losses) },
        { step: 'درآمد مشمول مالیات', amount: minorToDecimal(taxable) },
        { step: `مالیات به نرخ ${rate}`, amount: minorToDecimal(byRate) },
        { step: `حداقل مالیات (نرخ مؤثر ${floor})`, amount: minorToDecimal(floorTax) },
        { step: 'ذخیرهٔ مالیات (بیشتر دو مبلغ)', amount: minorToDecimal(provision) },
      ],
      taxableIncome: minorToDecimal(taxable),
      taxByRate: minorToDecimal(byRate),
      floorTax: minorToDecimal(floorTax),
      provision: minorToDecimal(provision),
      floorApplied: floorTax > byRate,
      effectiveRate: effective === null ? null : scaledToDecimal(effective, 6),
      voucher: { posted: false, lines },
      parameters,
      notes: [...CORPORATE_TAX_NOTES],
    };
  }
}
