import { Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Currency } from '../../currency/enums/currency.enum';
import { CHART_TEMPLATES, DEFAULT_CHART_TEMPLATE_KEY } from '../constants/iran-chart-template';
import { TenantProvisioningService } from '../../tenants/services/tenant-provisioning.service';
import {
  ApplyChartTemplateResponseDto,
  ChartTemplateResponseDto,
} from '../dto/fiscal-year.dto';
import { AccountLevel } from '../enums/accounting.enum';
import { AccountingRepository } from '../repositories/accounting.repository';

/** Account rows of a template as the repository inserts them (the same rows apply() and the lazy seed use). */
export function chartTemplateRows(key: string = DEFAULT_CHART_TEMPLATE_KEY) {
  const template = CHART_TEMPLATES.find((candidate) => candidate.key === key);
  if (!template) {
    throw new NotFoundException(`قالب سرفصل ${key} یافت نشد.`);
  }
  // standardKolCode and contra are template metadata only; the account row has no column for them.
  return template.accounts.map(({ code, name, accountType, level, parentCode, reportLine, systemPostedOnly }) => ({
    code,
    name,
    accountType,
    level,
    parentCode,
    reportLine,
    currency: Currency.IRR,
    balance: '0',
    systemPostedOnly: systemPostedOnly ?? false,
  }));
}

/** The standard Iranian charts a company can start from. */
@Injectable()
export class ChartTemplateService implements OnModuleInit {
  constructor(
    private readonly accountingRepository: AccountingRepository,
    /** Optional so unit tests can build the service without the tenants module. */
    @Optional() private readonly provisioning?: TenantProvisioningService,
  ) {}

  /** A new company gets the default 4-level chart when it is created (#1614). */
  onModuleInit(): void {
    this.provisioning?.register('default-chart', (tenantId) => this.applyDefaultIfEmpty(tenantId));
  }

  /**
   * Applies the default template to a company that has no accounts yet; a no-op when it already has
   * any (existing charts are never touched). Safe to call twice: inserts ignore existing codes.
   */
  async applyDefaultIfEmpty(tenantId: string): Promise<{ added: number; classified: number }> {
    if ((await this.accountingRepository.countAccounts(tenantId)) > 0) {
      return { added: 0, classified: 0 };
    }
    return this.apply(tenantId, DEFAULT_CHART_TEMPLATE_KEY);
  }

  list(): ChartTemplateResponseDto[] {
    return CHART_TEMPLATES.map(({ key, name, description, accounts }) => ({
      key,
      name,
      description,
      accountCount: accounts.length,
    }));
  }

  /**
   * Additive and repeatable: missing accounts are added, and accounts sharing a template code keep
   * their name, type and balance but gain a level and a statement line. Header levels (GROUP, KOL)
   * only land on accounts the template creates, because an existing account may hold postings.
   */
  async apply(tenantId: string, key: string): Promise<ApplyChartTemplateResponseDto> {
    const template = CHART_TEMPLATES.find((candidate) => candidate.key === key);
    if (!template) {
      throw new NotFoundException(`قالب سرفصل ${key} یافت نشد.`);
    }
    return this.accountingRepository.transaction(tenantId, async (manager) => {
      const existing = new Map(
        (await this.accountingRepository.findAllAccounts(tenantId, manager)).map((account) => [
          account.code,
          account,
        ]),
      );
      const missing = template.accounts.filter((account) => !existing.has(account.code));
      await this.accountingRepository.insertMissingAccounts(
        tenantId,
        chartTemplateRows(key).filter((account) => !existing.has(account.code)),
        manager,
      );
      let classified = 0;
      for (const account of template.accounts) {
        const current = existing.get(account.code);
        const isHeader = account.level === AccountLevel.GROUP || account.level === AccountLevel.KOL;
        if (!current || isHeader || current.level) {
          continue;
        }
        await this.accountingRepository.updateAccountMetadata(
          tenantId,
          account.code,
          {
            level: account.level,
            parentCode: account.parentCode,
            reportLine: current.reportLine ?? account.reportLine,
            systemPostedOnly: current.systemPostedOnly || (account.systemPostedOnly ?? false),
          },
          manager,
        );
        classified += 1;
      }
      return { added: missing.length, classified };
    });
  }
}
