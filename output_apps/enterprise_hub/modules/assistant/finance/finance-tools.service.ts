import { BadRequestException, HttpException, Injectable, Optional } from '@nestjs/common';
import { requireFieldVisibility, requireModulePermission, AccessRequest } from '../../access/access-context';
import { AccessAction, AccessModule } from '../../access/catalogue';
import { minorToDecimal, toMinor } from '../../accounting/money';
import { AgeingReport } from '../../accounting/reports/ageing';
import { FinancialReportsService } from '../../accounting/services/financial-reports.service';
import { AuthenticatedRequest } from '../../auth/guards/jwt-auth.guard';
import { CURRENCY_METADATA } from '../../currency/constants/currency.constants';
import { Currency } from '../../currency/enums/currency.enum';
import { CurrencyService } from '../../currency/services/currency.service';
import { InvoiceStatus } from '../../invoicing/enums/invoice-status.enum';
import { InvoicingService } from '../../invoicing/services/invoicing.service';
import { PartiesService } from '../../parties/services/parties.service';
import { VatReturnService } from '../../tax_compliance/reports/vat-return.service';
import { requireTenantId } from '../../tenants/tenant-context';
import { AssistantToolDefinition } from '../services/assistant-tools.service';
import { FinanceContext } from './finance-context';
import { FinanceLabelKey, FinanceMetricKey, label, metricLabel } from './finance-i18n';
import { FINANCE_PERIODS, FinancePeriod, requireIsoDay, resolveFinancePeriod } from './finance-period';

/** The only tools the finance assistant may call: a fixed, read-only allowlist. */
export const FINANCE_TOOL_NAMES = [
  'get_fx_rate',
  'get_profit_and_loss',
  'get_cash_balance',
  'get_trial_balance',
  'get_ageing',
  'get_top_parties',
  'get_vat_summary',
  'get_sales_summary',
] as const;
export type FinanceToolName = (typeof FINANCE_TOOL_NAMES)[number];

/** Module whose read permission each tool needs (checked per tool, never inferred from the name). */
export const FINANCE_TOOL_MODULE: Record<FinanceToolName, AccessModule> = {
  get_fx_rate: AccessModule.ACCOUNTING,
  get_profit_and_loss: AccessModule.ACCOUNTING,
  get_cash_balance: AccessModule.ACCOUNTING,
  get_trial_balance: AccessModule.ACCOUNTING,
  get_ageing: AccessModule.ACCOUNTING,
  get_top_parties: AccessModule.ACCOUNTING,
  get_vat_summary: AccessModule.TAX,
  get_sales_summary: AccessModule.INVOICING,
};

/** Money cells are exact decimal strings ("1000.00"); only int counts and rates are numbers. */
export type TableCell = string | number | null;
export interface FinanceTable {
  /** Tool that produced the table. */
  tool: FinanceToolName;
  columns: Array<{ key: string; label: string; kind: 'text' | 'money' | 'int' | 'rate' }>;
  rows: Array<Record<string, TableCell>>;
  currency: string;
}

/** Period, data date and currency of one tool result, so the answer can always state them. */
export interface FinanceMeta {
  tool: FinanceToolName;
  period: { from: string; to: string; label: string } | null;
  /** Civil day the data was read at; null for a configured reference value that carries no date. */
  asOf: string | null;
  currency: string;
  note?: string;
}

export type Args = Record<string, unknown>;
export interface HandlerOutput {
  result: Record<string, unknown>;
  table?: Omit<FinanceTable, 'tool' | 'currency'>;
  meta: Omit<FinanceMeta, 'tool' | 'currency'> & { currency?: string };
}

const PERIOD_ENUM = [...FINANCE_PERIODS];
const PERIOD_PROPS = {
  period: { type: 'string', enum: PERIOD_ENUM, description: 'Named period in the calendar of the company. Default this_month.' },
  from: { type: 'string', description: 'Optional explicit start day, YYYY-MM-DD. Overrides period.' },
  to: { type: 'string', description: 'Optional explicit end day (inclusive), YYYY-MM-DD.' },
};
const SIDE = { type: 'string', enum: ['receivable', 'payable'], description: 'receivable = customers owe us (debtors); payable = we owe suppliers (creditors).' };

const def = (name: FinanceToolName, description: string, properties: Record<string, unknown>, required: string[] = []): AssistantToolDefinition => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false } },
});

/** Tool definitions sent to the model. None of them accepts a tenant or company argument. */
export const FINANCE_TOOLS: AssistantToolDefinition[] = [
  def('get_fx_rate', 'Configured reference exchange rate between two currencies (not a live market quote). Use for the question what is the dollar rate.', {
    from: { type: 'string', description: 'ISO 4217 code, default USD.' },
    to: { type: 'string', description: 'ISO 4217 code, default the ledger currency.' },
  }),
  def('get_profit_and_loss', 'Revenue, cost of sales, gross profit, operating profit and net profit from the general ledger for a period.', PERIOD_PROPS),
  def('get_cash_balance', 'Cash on hand and bank balances of the general ledger as of today.', {}),
  def('get_trial_balance', 'Trial balance (largest account balances and the debit and credit totals) as of a day. Default today.', {
    date: { type: 'string', description: 'Optional day, YYYY-MM-DD.' },
  }),
  def('get_ageing', 'Ageing of open receivables (debtors) or payables (creditors) in day buckets, with the total over 30 days.', { side: SIDE }, ['side']),
  def('get_top_parties', 'Largest debtors (receivable) or creditors (payable) by open balance.', {
    side: SIDE,
    limit: { type: 'integer', minimum: 1, maximum: 10, description: 'How many parties, default 5.' },
  }, ['side']),
  def('get_vat_summary', 'VAT payable summary (output VAT, input VAT, amount payable) for a quarter.', {
    period: { type: 'string', enum: ['this_quarter', 'last_quarter'], description: 'Default this_quarter.' },
  }),
  def('get_sales_summary', 'Sales totals of issued and paid invoices in a period, per invoice currency.', PERIOD_PROPS),
];

export const ml = (ctx: FinanceContext, key: FinanceMetricKey): string => metricLabel(ctx.language, key);

export const stringArg = (args: Args, key: string): string | undefined => {
  const value = args[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new BadRequestException(`Argument ${key} must be a string.`);
  return value.trim().slice(0, 40) || undefined;
};

export const periodArgs = (args: Args) => ({ period: stringArg(args, 'period'), from: stringArg(args, 'from'), to: stringArg(args, 'to') });

/** Amount as an exact decimal string of the ledger minor units (never a JS float). */
export const amt = (minor: bigint): string => minorToDecimal(minor);
/** Toman is rial / 10; only shown for the IRR ledger. bigint math on minor units, exact string out. */
export const tmn = (minor: bigint): string => minorToDecimal(minor / 10n);
/**
 * Exact string of an amount a service returns as a major-unit JSON number or string (VatReturnService,
 * InvoicingService.summarize). toMinor is the one conversion from major to minor; the ledger services
 * above return bigint minor units and use amt directly.
 */
export const amtFromMajor = (value: number | string): string => minorToDecimal(toMinor(value));

/** Binds the finance tools to one request: tenant and pack come from the server, never from the model. */
export class FinanceToolRunner {
  private readonly tables: FinanceTable[] = [];
  private readonly metas: FinanceMeta[] = [];

  constructor(
    private readonly deps: FinanceToolsService,
    private readonly ctx: FinanceContext,
    private readonly now: Date,
  ) {}

  definitions(): AssistantToolDefinition[] {
    return FINANCE_TOOLS;
  }

  collected(): { tables: FinanceTable[]; meta: FinanceMeta[] } {
    return { tables: this.tables, meta: this.metas };
  }

  /**
   * Runs one allowlisted tool for the caller. The tenant is read from the verified JWT of the request;
   * arguments cannot change it. Unknown or non-finance tool names are refused before any data access.
   */
  async run(request: AuthenticatedRequest, name: string, args: Args): Promise<{ ok: boolean; result: unknown }> {
    const tenantId = requireTenantId(request);
    if (tenantId !== this.ctx.tenantId) {
      throw new BadRequestException('Tenant mismatch.');
    }
    if (!(FINANCE_TOOL_NAMES as readonly string[]).includes(name)) {
      return { ok: false, result: { error: `Unknown or disallowed tool: ${name.slice(0, 60)}` } };
    }
    const tool = name as FinanceToolName;
    try {
      requireModulePermission(request, FINANCE_TOOL_MODULE[tool], AccessAction.READ);
      const out = await this.deps.execute(tool, request, args ?? {}, this.ctx, this.now);
      const currency = out.meta.currency ?? this.ctx.currency;
      this.metas.push({ tool, period: out.meta.period, asOf: out.meta.asOf, currency, ...(out.meta.note ? { note: out.meta.note } : {}) });
      if (out.table) this.tables.push({ tool, currency, ...out.table });
      return { ok: true, result: out.result };
    } catch (error) {
      if (error instanceof HttpException) {
        return { ok: false, result: { error: error.message } };
      }
      throw error;
    }
  }
}

@Injectable()
export class FinanceToolsService {
  constructor(
    private readonly reports: FinancialReportsService,
    private readonly invoicing: InvoicingService,
    @Optional() private readonly vat?: VatReturnService,
    @Optional() private readonly currencies?: CurrencyService,
    @Optional() private readonly parties?: PartiesService,
  ) {}

  forContext(ctx: FinanceContext, now: Date = new Date()): FinanceToolRunner {
    return new FinanceToolRunner(this, ctx, now);
  }

  async execute(tool: FinanceToolName, request: AuthenticatedRequest, args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    switch (tool) {
      case 'get_fx_rate':
        return this.fxRate(args, ctx);
      case 'get_profit_and_loss':
        return this.profitAndLoss(request, args, ctx, now);
      case 'get_cash_balance':
        return this.cashBalance(ctx, now);
      case 'get_trial_balance':
        return this.trialBalance(args, ctx, now);
      case 'get_ageing':
        return this.ageing(args, ctx, now);
      case 'get_top_parties':
        return this.topParties(args, ctx, now);
      case 'get_vat_summary':
        return this.vatSummary(args, ctx, now);
      case 'get_sales_summary':
        return this.salesSummary(args, ctx, now);
    }
  }

  private col(ctx: FinanceContext, key: FinanceLabelKey, kind: FinanceTable['columns'][number]['kind'] = 'text', as?: string) {
    return { key: as ?? key, label: label(ctx.language, key), kind };
  }

  private today(ctx: FinanceContext, now: Date): string {
    return resolveFinancePeriod({ period: 'today' }, ctx, now).asOf;
  }

  private async fxRate(args: Args, ctx: FinanceContext): Promise<HandlerOutput> {
    if (!this.currencies) throw new BadRequestException('Exchange rates are not available.');
    const from = (stringArg(args, 'from') ?? 'USD').toUpperCase();
    const to = (stringArg(args, 'to') ?? ctx.currency).toUpperCase();
    if (!this.currencies.isSupported(from) || !this.currencies.isSupported(to)) {
      throw new BadRequestException(`Unsupported currency. Supported: ${Object.keys(CURRENCY_METADATA).join(', ')}`);
    }
    const rate = this.currencies.getRate(from as Currency, to as Currency);
    // The rate is an environment override or a built-in default constant: it has no quote date, so none is shown.
    return {
      result: {
        source_record_id: `fx:${from}:${to}`,
        from,
        to,
        rate,
        source: 'configured_reference_rate',
        isLiveMarketRate: false,
        quoteDate: null,
        note: 'Reference rate configured in the platform, not a live market quote and without a quote date. Say so in the answer.',
      },
      table: {
        columns: [this.col(ctx, 'currency', 'text', 'from'), this.col(ctx, 'currency', 'text', 'to'), this.col(ctx, 'rate', 'rate')],
        rows: [{ from, to, rate }],
      },
      meta: { period: null, asOf: null, currency: to, note: 'reference rate, not a live quote' },
    };
  }

  private async profitAndLoss(request: AuthenticatedRequest, args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const access = (request as AccessRequest).access;
    if (!access) throw new BadRequestException('Access context missing.');
    requireFieldVisibility(access, 'margin');
    const period = resolveFinancePeriod(periodArgs(args), ctx, now);
    const s = await this.reports.incomeStatement(ctx.tenantId, { from: period.from, to: period.to });
    const irr = ctx.currency === 'IRR';
    const lines: Array<[string, bigint]> = [
      ['revenue', s.revenue.total],
      ['costOfSales', s.costOfSales.total],
      ['grossProfit', s.grossProfit],
      ['operatingExpenses', s.operatingExpenses.total],
      ['operatingProfit', s.operatingProfit],
      ['netProfit', s.netProfit],
    ];
    const range = { from: period.from, to: period.to, label: period.label };
    const result: Record<string, unknown> = {
      source_record_id: `income-statement:${period.from}:${period.to}`,
      period: range,
      asOf: period.asOf,
      currency: ctx.currency,
    };
    for (const [key, value] of lines) {
      result[key] = amt(value);
      if (irr) result[`${key}Toman`] = tmn(value);
    }
    return {
      result,
      table: {
        columns: [this.col(ctx, 'metric'), this.col(ctx, 'value', 'money')],
        rows: lines.map(([key, value]) => ({ metric: ml(ctx, key as FinanceMetricKey), value: amt(value) })),
      },
      meta: { period: range, asOf: period.asOf },
    };
  }

  private async cashBalance(ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const asOf = this.today(ctx, now);
    const d = await this.reports.dashboard(ctx.tenantId, { to: asOf });
    const total = d.cash + d.bank;
    const irr = ctx.currency === 'IRR';
    return {
      result: {
        source_record_id: `cash:${asOf}`,
        asOf,
        currency: ctx.currency,
        cash: amt(d.cash),
        bank: amt(d.bank),
        total: amt(total),
        ...(irr ? { cashToman: tmn(d.cash), bankToman: tmn(d.bank), totalToman: tmn(total) } : {}),
      },
      table: {
        columns: [this.col(ctx, 'metric'), this.col(ctx, 'value', 'money')],
        rows: [{ metric: ml(ctx, 'cash'), value: amt(d.cash) }, { metric: ml(ctx, 'bank'), value: amt(d.bank) }, { metric: ml(ctx, 'total'), value: amt(total) }],
      },
      meta: { period: null, asOf },
    };
  }

  private async trialBalance(args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const date = stringArg(args, 'date');
    const asOf = date ? resolveFinancePeriod({ to: date }, ctx, now).to : this.today(ctx, now);
    const report = await this.reports.trialBalance(ctx.tenantId, { to: asOf });
    const signed = (row: { endingDebit: bigint; endingCredit: bigint }) => row.endingDebit - row.endingCredit;
    const abs = (n: bigint) => (n < 0n ? -n : n);
    const top = [...report.rows]
      .filter((row) => signed(row) !== 0n)
      .sort((a, b) => (abs(signed(b)) > abs(signed(a)) ? 1 : abs(signed(b)) < abs(signed(a)) ? -1 : 0))
      .slice(0, 15);
    const range = { from: report.period.from, to: asOf, label: `${report.period.from}..${asOf}` };
    return {
      result: {
        source_record_id: `trial-balance:${asOf}`,
        asOf,
        period: range,
        currency: ctx.currency,
        totalDebit: amt(report.totals.endingDebit),
        totalCredit: amt(report.totals.endingCredit),
        balanced: report.balanced,
        accountsShown: top.length,
        accounts: top.map((row) => ({ code: row.code, name: row.name, debit: amt(row.endingDebit), credit: amt(row.endingCredit) })),
      },
      table: {
        columns: [this.col(ctx, 'account', 'text', 'name'), this.col(ctx, 'debit', 'money'), this.col(ctx, 'credit', 'money')],
        rows: top.map((row) => ({ name: `${row.code} ${row.name}`, debit: amt(row.endingDebit), credit: amt(row.endingCredit) })),
      },
      meta: { period: range, asOf },
    };
  }

  private sideArg(args: Args): 'receivable' | 'payable' {
    const side = stringArg(args, 'side');
    if (side !== 'receivable' && side !== 'payable') throw new BadRequestException('side must be receivable or payable.');
    return side;
  }

  private async ageing(args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const side = this.sideArg(args);
    const asOf = this.today(ctx, now);
    const report = await this.reports.ageing(ctx.tenantId, { side, to: asOf });
    const buckets = report.buckets.map((bucket, index) => ({
      bucket: bucket.toDay === null ? `${bucket.fromDay}+` : `${bucket.fromDay}-${bucket.toDay}`,
      overThirty: bucket.fromDay > 30,
      amount: report.totals.amounts[index] ?? 0n,
    }));
    const over30 = buckets.filter((b) => b.overThirty).reduce((sum, b) => sum + b.amount, 0n);
    const irr = ctx.currency === 'IRR';
    return {
      result: {
        source_record_id: `ageing:${side}:${asOf}`,
        side,
        asOf,
        currency: ctx.currency,
        totalOpen: amt(report.totals.open),
        unappliedCredits: amt(report.totals.unapplied),
        netBalance: amt(report.totals.balance),
        overThirtyDays: amt(over30),
        ...(irr ? { totalOpenToman: tmn(report.totals.open), overThirtyDaysToman: tmn(over30) } : {}),
        buckets: buckets.map((b) => ({ bucket: b.bucket, amount: amt(b.amount) })),
      },
      table: {
        columns: [this.col(ctx, 'bucket'), this.col(ctx, 'amount', 'money')],
        rows: buckets.map((b) => ({ bucket: b.bucket, amount: amt(b.amount) })),
      },
      meta: { period: null, asOf, note: 'age counted from the document date' },
    };
  }

  private async topParties(args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const side = this.sideArg(args);
    const requested = Math.trunc(Number(args.limit ?? 5));
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 10) : 5;
    const asOf = this.today(ctx, now);
    const report: AgeingReport = await this.reports.ageing(ctx.tenantId, { side, to: asOf });
    const byParty = new Map<string, { balance: bigint; oldest: string | null }>();
    for (const row of report.rows) {
      if (!row.partyCode) continue;
      const entry = byParty.get(row.partyCode) ?? { balance: 0n, oldest: null };
      entry.balance += row.balance;
      if (row.oldestOpenDay && (!entry.oldest || row.oldestOpenDay < entry.oldest)) entry.oldest = row.oldestOpenDay;
      byParty.set(row.partyCode, entry);
    }
    const top = [...byParty.entries()]
      .filter(([, v]) => v.balance > 0n)
      .sort((a, b) => (b[1].balance > a[1].balance ? 1 : b[1].balance < a[1].balance ? -1 : 0))
      .slice(0, limit);
    const rows: Array<{ code: string; name: string; balance: bigint; oldest: string | null }> = [];
    for (const [code, v] of top) {
      let name: string | null = null;
      try {
        name = (await this.parties?.getByCode(ctx.tenantId, code))?.name ?? null;
      } catch {
        name = null; // no master record: the code is shown instead
      }
      rows.push({ code, name: name ?? code, balance: v.balance, oldest: v.oldest });
    }
    return {
      result: {
        source_record_id: `top-parties:${side}:${asOf}`,
        side,
        asOf,
        currency: ctx.currency,
        parties: rows.map((r) => ({ code: r.code, name: r.name, balance: amt(r.balance), oldestOpenDay: r.oldest })),
      },
      table: {
        columns: [this.col(ctx, 'party', 'text', 'name'), this.col(ctx, 'balance', 'money'), this.col(ctx, 'oldestOpen', 'text', 'oldest')],
        rows: rows.map((r) => ({ name: r.name, balance: amt(r.balance), oldest: r.oldest })),
      },
      meta: { period: null, asOf },
    };
  }

  private async vatSummary(args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const name = stringArg(args, 'period') ?? 'this_quarter';
    if (name !== 'this_quarter' && name !== 'last_quarter') throw new BadRequestException('period must be this_quarter or last_quarter.');
    const period = resolveFinancePeriod({ period: name }, ctx, now);
    const range = { from: period.from, to: period.to, label: period.label };
    const quarter = /(\d+) Q(\d)/.exec(period.label);
    if (ctx.calendar !== 'jalali' || ctx.currency !== 'IRR' || !this.vat || !quarter) {
      // No VAT return computation exists for this pack yet: say so instead of guessing.
      return {
        result: { supported: false, asOf: period.asOf, currency: ctx.currency, reason: 'A VAT summary is not available for the country pack of this company yet.' },
        meta: { period: range, asOf: period.asOf, note: 'VAT summary not supported for this pack' },
      };
    }
    // vatReturn returns major-unit amounts (fromMinor of its ledger sums), so amtFromMajor is the only conversion.
    const v = await this.vat.vatReturn(ctx.tenantId, Number(quarter[1]), Number(quarter[2]));
    if (!v.ledger.reconciled) {
      // Same rule as the vat_payable_season metric: a draft that does not match the ledger is not a certain figure.
      return {
        result: { supported: true, certain: false, asOf: period.asOf, currency: ctx.currency, period: range, reason: 'The VAT draft of this quarter does not match the ledger, so the payable amount is not certain.' },
        meta: { period: range, asOf: period.asOf, note: 'VAT draft not reconciled with the ledger' },
      };
    }
    return {
      result: {
        source_record_id: `vat:${quarter[1]}:${quarter[2]}`,
        supported: true,
        certain: true,
        period: range,
        asOf: period.asOf,
        currency: ctx.currency,
        status: v.status,
        outputVat: amtFromMajor(v.output.vat),
        inputVat: amtFromMajor(v.input.vat),
        carriedCreditIn: amtFromMajor(v.carriedCreditIn),
        payable: amtFromMajor(v.payable),
        payableToman: tmn(toMinor(v.payable)),
        reconciledWithLedger: true,
      },
      table: {
        columns: [this.col(ctx, 'metric'), this.col(ctx, 'value', 'money')],
        rows: [
          { metric: ml(ctx, 'outputVat'), value: amtFromMajor(v.output.vat) },
          { metric: ml(ctx, 'inputVat'), value: amtFromMajor(v.input.vat) },
          { metric: ml(ctx, 'carriedCreditIn'), value: amtFromMajor(v.carriedCreditIn) },
          { metric: ml(ctx, 'payable'), value: amtFromMajor(v.payable) },
        ],
      },
      meta: { period: range, asOf: period.asOf },
    };
  }

  private async salesSummary(args: Args, ctx: FinanceContext, now: Date): Promise<HandlerOutput> {
    const period: FinancePeriod = resolveFinancePeriod(periodArgs(args), ctx, now);
    // Instants for the repository: civil day boundaries in the zone of the pack.
    const rows = await this.invoicing.summarize(ctx.tenantId, {
      statuses: [InvoiceStatus.ISSUED, InvoiceStatus.PAID],
      from: dayStart(period.from, ctx),
      to: dayStart(nextDay(period.to), ctx),
    });
    const byCurrency = new Map<string, { count: number; total: bigint; tax: bigint }>();
    // summarize returns major-unit sums of numeric columns (SUM of finalPayable / totalTax), not minor units.
    for (const row of rows) {
      const entry = byCurrency.get(row.currency) ?? { count: 0, total: 0n, tax: 0n };
      entry.count += row.count;
      entry.total += toMinor(row.total);
      entry.tax += toMinor(row.tax);
      byCurrency.set(row.currency, entry);
    }
    const list = [...byCurrency.entries()].map(([currency, v]) => ({ currency, count: v.count, total: v.total, vat: v.tax }));
    const range = { from: period.from, to: period.to, label: period.label };
    return {
      result: {
        source_record_id: `sales:${period.from}:${period.to}`,
        period: range,
        asOf: period.asOf,
        byCurrency: list.map((r) => ({ currency: r.currency, invoices: r.count, total: amt(r.total), vat: amt(r.vat) })),
        note: 'Issued and paid invoices only, per invoice currency; drafts and cancelled are excluded.',
      },
      table: {
        columns: [this.col(ctx, 'currency'), this.col(ctx, 'invoices', 'int'), this.col(ctx, 'amount', 'money'), this.col(ctx, 'vat', 'money')],
        rows: list.map((r) => ({ currency: r.currency, invoices: r.count, amount: amt(r.total), vat: amt(r.vat) })),
      },
      meta: { period: range, asOf: period.asOf },
    };
  }
}

const nextDay = (iso: string): string => new Date(Date.parse(`${requireIsoDay(iso, 'day')}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Instant at which a civil day starts in the zone of the pack (no date library: Intl gives the zone offset). */
function dayStart(iso: string, ctx: Pick<FinanceContext, 'timeZone'>): Date {
  const utc = Date.parse(`${iso}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ctx.timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(new Date(utc));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(utc - (asLocal - utc));
}
