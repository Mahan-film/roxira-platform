import 'reflect-metadata';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { requestWithAccess } from '../../../test/support/access-stub';
import { UserRole } from '../../auth/enums/user-role.enum';
import { TenantRole } from '../../tenants/enums/tenant-role.enum';
import { CountryPack } from '../../country_packs/country-pack.types';
import { FinanceChatDto } from '../dto/finance-chat.dto';
import { LlmTurn } from '../services/assistant-llm.service';
import { AssistantRateLimiterService } from '../services/assistant-rate-limiter.service';
import { AssistantService } from '../services/assistant.service';
import { buildFinanceContext } from './finance-context';
import { FinanceAssistantService } from './finance-assistant.service';
import { FINANCE_TOOL_NAMES, FINANCE_TOOLS, FinanceToolsService } from './finance-tools.service';

const NOW = new Date('2026-12-01T10:00:00Z');
const user = { role: UserRole.USER, tenantId: 'tenant-a', tenantRole: TenantRole.OWNER, sub: 'u1' };
const owner = requestWithAccess(user);
const HOSTILE = { tenantId: 'tenant-b', tenant_id: 'tenant-b', companyId: 'c-b' };

const dePack = {
  country: 'DE',
  locale: { languages: ['de-DE', 'en-DE'], direction: 'ltr', displayDigits: 'latn', currency: { code: 'EUR', minorUnits: 2 }, timeZone: 'Europe/Berlin' },
  calendars: { primary: 'gregorian' },
} as unknown as CountryPack;
const irPack = {
  country: 'IR',
  locale: { languages: ['fa-IR', 'en'], direction: 'rtl', displayDigits: 'arab', currency: { code: 'IRR', minorUnits: 0 }, timeZone: 'Asia/Tehran' },
  calendars: { primary: 'jalali' },
} as unknown as CountryPack;

const statement = {
  revenue: { total: 500_000_00n },
  costOfSales: { total: 200_000_00n },
  grossProfit: 300_000_00n,
  operatingExpenses: { total: 100_000_00n },
  operatingProfit: 200_000_00n,
  netProfit: 123_456_00n + 78n,
};

function build() {
  const reports = {
    incomeStatement: jest.fn().mockResolvedValue(statement),
    dashboard: jest.fn().mockResolvedValue({ cash: 1_000_00n, bank: 2_500_50n }),
    trialBalance: jest.fn().mockResolvedValue({
      period: { from: '2026-01-01', to: '2026-12-01', yearStart: '2026-01-01' },
      rows: [
        { code: '1000', name: 'Bank', endingDebit: 900_00n, endingCredit: 0n },
        { code: '2000', name: 'Payables', endingDebit: 0n, endingCredit: 400_00n },
        { code: '3000', name: 'Zero', endingDebit: 5n, endingCredit: 5n },
      ],
      totals: { endingDebit: 900_00n, endingCredit: 900_00n },
      balanced: true,
    }),
    ageing: jest.fn().mockResolvedValue({
      side: 'receivable',
      asOf: '2026-12-01',
      buckets: [{ fromDay: 0, toDay: 30 }, { fromDay: 31, toDay: 60 }, { fromDay: 61, toDay: 90 }, { fromDay: 91, toDay: null }],
      rows: [
        { accountCode: '1100', accountName: 'AR', partyCode: 'P1', amounts: [], open: 0n, unapplied: 0n, balance: 700_00n, oldestOpenDay: '2026-01-05' },
        { accountCode: '1100', accountName: 'AR', partyCode: 'P2', amounts: [], open: 0n, unapplied: 0n, balance: 900_00n, oldestOpenDay: '2026-09-05' },
        { accountCode: '1100', accountName: 'AR', partyCode: 'P3', amounts: [], open: 0n, unapplied: 0n, balance: -50_00n, oldestOpenDay: null },
        { accountCode: '1100', accountName: 'AR', partyCode: null, amounts: [], open: 0n, unapplied: 0n, balance: 10_00n, oldestOpenDay: null },
      ],
      totals: { amounts: [900_00n, 100_00n, 50_00n, 600_00n], open: 1650_00n, unapplied: 0n, balance: 1650_00n },
    }),
  };
  const invoicing = { summarize: jest.fn().mockResolvedValue([{ currency: 'EUR', status: 'issued', count: 3, total: 1190.5, tax: 190.5 }]) };
  const vat = {
    vatReturn: jest.fn().mockResolvedValue({
      status: 'draft',
      output: { vat: 900 },
      input: { vat: 400 },
      carriedCreditIn: 0,
      payable: 500,
      ledger: { reconciled: true },
    }),
  };
  const currencies = { isSupported: (c: string) => ['USD', 'EUR', 'IRR'].includes(c), getRate: jest.fn().mockReturnValue(0.92) };
  const parties = { getByCode: jest.fn(async (_t: string, code: string) => ({ name: code === 'P1' ? 'Alpha GmbH' : 'Beta' })) };
  const tools = new FinanceToolsService(reports as never, invoicing as never, vat as never, currencies as never, parties as never);
  return { reports, invoicing, vat, currencies, parties, tools };
}

describe('FinanceToolRunner (allowlist, tenant, permissions)', () => {
  const ctx = buildFinanceContext(owner, dePack);

  it('exposes exactly the eight finance tools and none accepts a tenant or company argument', () => {
    expect(FINANCE_TOOLS.map((t) => t.function.name)).toEqual([...FINANCE_TOOL_NAMES]);
    for (const tool of FINANCE_TOOLS) {
      const keys = Object.keys((tool.function.parameters.properties ?? {}) as object);
      expect(keys.some((key) => /tenant|company|org/i.test(key))).toBe(false);
      expect(tool.function.parameters.additionalProperties).toBe(false);
    }
  });

  it.each(['crm_list_leads', 'accounting_profit', 'profit', 'invoicing_sales_summary', 'inventory_low_stock', 'constructor', '__proto__', 'delete_everything', ''])(
    'rejects non-finance tool %p before touching any data',
    async (name) => {
      const f = build();
      const out = await f.tools.forContext(ctx, NOW).run(owner, name, {});
      expect(out.ok).toBe(false);
      expect(JSON.stringify(out.result)).toMatch(/Unknown or disallowed tool/);
      expect(f.reports.incomeStatement).not.toHaveBeenCalled();
      expect(f.reports.dashboard).not.toHaveBeenCalled();
      expect(f.invoicing.summarize).not.toHaveBeenCalled();
    },
  );

  it('tenant comes from the verified request, never from model arguments', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    await runner.run(owner, 'get_profit_and_loss', { period: 'this_month', ...HOSTILE });
    await runner.run(owner, 'get_cash_balance', HOSTILE);
    await runner.run(owner, 'get_trial_balance', HOSTILE);
    await runner.run(owner, 'get_ageing', { side: 'receivable', ...HOSTILE });
    await runner.run(owner, 'get_top_parties', { side: 'receivable', ...HOSTILE });
    await runner.run(owner, 'get_sales_summary', HOSTILE);
    const mocks = [f.reports.incomeStatement, f.reports.dashboard, f.reports.trialBalance, f.reports.ageing, f.invoicing.summarize, f.parties.getByCode];
    for (const mock of mocks) {
      expect(mock).toHaveBeenCalled();
      for (const call of mock.mock.calls) {
        expect(call[0]).toBe('tenant-a');
        expect(JSON.stringify(call)).not.toContain('tenant-b');
      }
    }
  });

  it('refuses a runner used with a request of another tenant', async () => {
    const f = build();
    const other = requestWithAccess({ ...user, tenantId: 'tenant-b' });
    await expect(f.tools.forContext(ctx, NOW).run(other, 'get_cash_balance', {})).rejects.toBeInstanceOf(BadRequestException);
    expect(f.reports.dashboard).not.toHaveBeenCalled();
  });

  it('needs the read permission of the module of each tool (no fallthrough)', async () => {
    const f = build();
    const noPerms = { user, access: { ...(owner as { access: object }).access, permissions: new Set<string>() } } as never;
    for (const name of FINANCE_TOOL_NAMES) {
      const out = await f.tools.forContext(ctx, NOW).run(noPerms, name, { side: 'receivable' });
      expect(out.ok).toBe(false);
    }
    expect(f.reports.incomeStatement).not.toHaveBeenCalled();
    expect(f.reports.ageing).not.toHaveBeenCalled();
    expect(f.invoicing.summarize).not.toHaveBeenCalled();
  });

  it('hides profit from a role without the margin field', async () => {
    const f = build();
    const base = (owner as { access: Record<string, unknown> }).access;
    const noMargin = { user, access: { ...base, fieldVisibility: { cost: true, margin: false, salary: false } } } as never;
    const out = await f.tools.forContext(ctx, NOW).run(noMargin, 'get_profit_and_loss', {});
    expect(out.ok).toBe(false);
    expect(f.reports.incomeStatement).not.toHaveBeenCalled();
  });

  it('validates arguments', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    expect((await runner.run(owner, 'get_ageing', { side: 'sideways' })).ok).toBe(false);
    expect((await runner.run(owner, 'get_profit_and_loss', { period: 'next_decade' })).ok).toBe(false);
    expect((await runner.run(owner, 'get_fx_rate', { from: 'XXX' })).ok).toBe(false);
    expect((await runner.run(owner, 'get_trial_balance', { date: '2026-02-30' })).ok).toBe(false);
  });

  it('returns period, data date and currency with every result, plus a table', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    const pl = await runner.run(owner, 'get_profit_and_loss', { period: 'this_month' });
    expect(f.reports.incomeStatement).toHaveBeenCalledWith('tenant-a', { from: '2026-12-01', to: '2026-12-31' });
    expect(pl.result).toMatchObject({ period: { from: '2026-12-01', to: '2026-12-31' }, asOf: '2026-12-01', currency: 'EUR', netProfit: '123456.78' });
    expect(pl.result).not.toHaveProperty('netProfitToman');
    await runner.run(owner, 'get_cash_balance', {});
    const { tables, meta } = runner.collected();
    expect(meta).toEqual([
      expect.objectContaining({ tool: 'get_profit_and_loss', currency: 'EUR', asOf: '2026-12-01', period: expect.objectContaining({ from: '2026-12-01' }) }),
      expect.objectContaining({ tool: 'get_cash_balance', period: null, asOf: '2026-12-01' }),
    ]);
    expect(tables[0].columns.map((c) => c.label)).toEqual(['Kennzahl', 'Wert']);
    expect(tables[1].rows).toEqual([
      { metric: 'Kasse', value: '1000.00' },
      { metric: 'Bank', value: '2500.50' },
      { metric: 'Summe', value: '3500.50' },
    ]);
  });

  it('default pack gives toman next to rial, Persian labels and jalali periods', async () => {
    const f = build();
    const faCtx = buildFinanceContext(owner, irPack);
    const runner = f.tools.forContext(faCtx, NOW);
    const out = await runner.run(owner, 'get_cash_balance', {});
    expect(out.result).toMatchObject({ currency: 'IRR', cash: '1000.00', cashToman: '100.00' });
    await runner.run(owner, 'get_profit_and_loss', { period: 'this_month' });
    expect(f.reports.incomeStatement).toHaveBeenCalledWith('tenant-a', { from: '2026-11-22', to: '2026-12-21' });
    expect(runner.collected().tables[0].columns[0].label).toBe('شاخص');
    expect(faCtx).toMatchObject({ language: 'fa', direction: 'rtl', calendar: 'jalali' });
  });

  it('ageing returns the over 30 day total; top parties are sorted, limited and named', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    const ageing = await runner.run(owner, 'get_ageing', { side: 'receivable' });
    expect(ageing.result).toMatchObject({ totalOpen: '1650.00', netBalance: '1650.00', unappliedCredits: '0.00', overThirtyDays: '750.00', asOf: '2026-12-01' });
    const top = await runner.run(owner, 'get_top_parties', { side: 'receivable', limit: 1 });
    expect(top.result).toMatchObject({ parties: [{ code: 'P2', name: 'Beta', balance: '900.00' }] });
    const all = await runner.run(owner, 'get_top_parties', { side: 'receivable', limit: 99 });
    // P3 has a credit balance and the row without a party is skipped.
    expect((all.result as { parties: Array<{ code: string }> }).parties.map((p) => p.code)).toEqual(['P2', 'P1']);
  });

  it('trial balance lists the largest non-zero balances and the totals', async () => {
    const f = build();
    const out = await f.tools.forContext(ctx, NOW).run(owner, 'get_trial_balance', { date: '2026-11-30' });
    expect(f.reports.trialBalance).toHaveBeenCalledWith('tenant-a', { to: '2026-11-30' });
    expect(out.result).toMatchObject({ asOf: '2026-11-30', totalDebit: '900.00', totalCredit: '900.00', balanced: true, accountsShown: 2 });
  });

  it('VAT summary: computed for the default pack, honestly unsupported for the DE pack', async () => {
    const f = build();
    const fa = await f.tools.forContext(buildFinanceContext(owner, irPack), NOW).run(owner, 'get_vat_summary', { period: 'this_quarter' });
    expect(f.vat.vatReturn).toHaveBeenCalledWith('tenant-a', 1405, 3);
    expect(fa.result).toMatchObject({ supported: true, payable: '500.00', payableToman: '50.00', outputVat: '900.00' });
    const de = await f.tools.forContext(ctx, NOW).run(owner, 'get_vat_summary', {});
    expect(de.result).toMatchObject({ supported: false });
    expect(f.vat.vatReturn).toHaveBeenCalledTimes(1);
  });

  it('VAT summary withholds the payable amount when the draft does not match the ledger', async () => {
    const f = build();
    f.vat.vatReturn.mockResolvedValueOnce({ status: 'draft', output: { vat: 1 }, input: { vat: 1 }, carriedCreditIn: 0, payable: 77, ledger: { reconciled: false } });
    const out = await f.tools.forContext(buildFinanceContext(owner, irPack), NOW).run(owner, 'get_vat_summary', {});
    expect(out.result).toMatchObject({ supported: true, certain: false });
    expect(JSON.stringify(out.result)).not.toContain('77');
  });

  it('FX rate is labelled as a configured reference rate, never as live', async () => {
    const f = build();
    const out = await f.tools.forContext(buildFinanceContext(owner, dePack), NOW).run(owner, 'get_fx_rate', {});
    expect(f.currencies.getRate).toHaveBeenCalledWith('USD', 'EUR');
    expect(out.result).toMatchObject({ rate: 0.92, isLiveMarketRate: false, source: 'configured_reference_rate', quoteDate: null });
    expect(out.result).not.toHaveProperty('asOf');
  });

  it('FX meta carries no data date, so the answer cannot claim one', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    await runner.run(owner, 'get_fx_rate', {});
    expect(runner.collected().meta[0]).toMatchObject({ tool: 'get_fx_rate', asOf: null, period: null });
  });

  it('units: ledger bigint minor units go out as exact decimal strings, never floats', async () => {
    const f = build();
    f.reports.dashboard.mockResolvedValueOnce({ cash: 1_000_00n, bank: 0n });
    const out = await f.tools.forContext(buildFinanceContext(owner, irPack), NOW).run(owner, 'get_cash_balance', {});
    expect(out.result).toMatchObject({ cash: '1000.00', cashToman: '100.00' });
    // beyond 2^53 a float cannot carry the amount; the string stays exact
    f.reports.dashboard.mockResolvedValueOnce({ cash: 123_456_789_012_345_678_90n, bank: 1n });
    const big = await f.tools.forContext(ctx, NOW).run(owner, 'get_cash_balance', {});
    expect(big.result).toMatchObject({ cash: '123456789012345678.90', bank: '0.01' });
  });

  it('units: get_sales_summary reads InvoicingService.summarize as major units (1000.5 in -> "1000.50" out, no x100)', async () => {
    const f = build();
    f.invoicing.summarize.mockResolvedValueOnce([
      { currency: 'IRR', status: 'issued', count: 2, total: 1000, tax: 90 },
      { currency: 'IRR', status: 'paid', count: 1, total: 0.5, tax: 0.05 },
    ]);
    const out = await f.tools.forContext(ctx, NOW).run(owner, 'get_sales_summary', {});
    expect(out.result).toMatchObject({ byCurrency: [{ currency: 'IRR', invoices: 3, total: '1000.50', vat: '90.05' }] });
  });

  it('units: get_vat_summary reads VatReturnService amounts as major units ("1000" in -> "1000.00", toman "100.00")', async () => {
    const f = build();
    f.vat.vatReturn.mockResolvedValueOnce({ status: 'draft', output: { vat: '2000' }, input: { vat: 1000 }, carriedCreditIn: 0, payable: 1000, ledger: { reconciled: true } });
    const runner = f.tools.forContext(buildFinanceContext(owner, irPack), NOW);
    const out = await runner.run(owner, 'get_vat_summary', {});
    expect(out.result).toMatchObject({ outputVat: '2000.00', inputVat: '1000.00', payable: '1000.00', payableToman: '100.00' });
    expect(runner.collected().tables[0].rows.map((row) => row.value)).toEqual(['2000.00', '1000.00', '0.00', '1000.00']);
  });

  it('money cells in tables and results are strings, not numbers', async () => {
    const f = build();
    const runner = f.tools.forContext(ctx, NOW);
    for (const [name, args] of [['get_profit_and_loss', {}], ['get_cash_balance', {}], ['get_trial_balance', {}], ['get_ageing', { side: 'receivable' }], ['get_top_parties', { side: 'receivable' }], ['get_sales_summary', {}]] as const) {
      await runner.run(owner, name, args);
    }
    for (const table of runner.collected().tables) {
      const moneyKeys = table.columns.filter((c) => c.kind === 'money').map((c) => c.key);
      expect(moneyKeys.length).toBeGreaterThan(0);
      for (const row of table.rows) for (const key of moneyKeys) expect(typeof row[key]).toBe('string');
    }
  });

  it('sales summary converts civil days to zone instants', async () => {
    const f = build();
    await f.tools.forContext(ctx, NOW).run(owner, 'get_sales_summary', { period: 'this_month' });
    const options = f.invoicing.summarize.mock.calls[0][1];
    expect(options.from.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(options.to.toISOString()).toBe('2026-12-31T23:00:00.000Z');
  });
});

describe('FinanceAssistantService (LLM mocked)', () => {
  const toolTurn = (name: string, args: unknown): LlmTurn => ({
    model: 'm',
    content: null,
    toolCalls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });
  const textTurn = (content: string): LlmTurn => ({ model: 'm', content, toolCalls: [] });

  function setup(pack: CountryPack | null, turns: LlmTurn[]) {
    const f = build();
    const llm = { complete: jest.fn() };
    for (const turn of turns) llm.complete.mockResolvedValueOnce(turn);
    const limiter = new AssistantRateLimiterService();
    const entitlements = {
      consume: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const assistant = new AssistantService(llm as never, {} as never, limiter, undefined, entitlements as never);
    const capture = { transcribe: jest.fn().mockResolvedValue({ content: '  what was our profit today?  ' }) };
    const packs = { resolveForTenant: jest.fn().mockResolvedValue(pack) };
    const service = new FinanceAssistantService(assistant, f.tools, limiter, packs as never, capture as never);
    return { f, llm, limiter, service, capture, packs };
  }

  it('routes a profit question to get_profit_and_loss and returns period, data date, table and locale', async () => {
    const { f, llm, service } = setup(dePack, [
      toolTurn('get_profit_and_loss', { period: 'this_month', ...HOSTILE }),
      textTurn('Net profit from 2026-12-01 to 2026-12-31 is 123456.78 EUR (data as of 2026-12-01).'),
    ]);
    const dto = plainToInstance(FinanceChatDto, { message: 'What was our profit this month?' });
    const out = await service.chat(owner, dto, NOW);
    const offered = llm.complete.mock.calls[0][1].map((t: { function: { name: string } }) => t.function.name);
    expect(offered).toEqual([...FINANCE_TOOL_NAMES]);
    expect(f.reports.incomeStatement).toHaveBeenCalledWith('tenant-a', { from: '2026-12-01', to: '2026-12-31' });
    expect(out.toolCalls).toEqual([expect.objectContaining({ name: 'get_profit_and_loss', ok: true })]);
    expect(out).toMatchObject({ language: 'de', direction: 'ltr', currency: 'EUR', numberLocale: 'de-DE', abstained: false });
    expect(out.meta[0]).toMatchObject({ asOf: '2026-12-01', period: { from: '2026-12-01' } });
    expect(out.tables[0].rows[5]).toMatchObject({ value: '123456.78' });
    // The system prompt is built on the server from the pack.
    const system = llm.complete.mock.calls[0][0][0].content as string;
    expect(system).toContain('German');
    expect(system).toContain('EUR');
  });

  it('a model call to a non-finance tool is rejected and no data is read', async () => {
    const { f, service } = setup(dePack, [toolTurn('crm_list_leads', {}), textTurn('I cannot say.')]);
    const out = await service.chat(owner, plainToInstance(FinanceChatDto, { message: 'list leads' }), NOW);
    expect(out.toolCalls).toEqual([expect.objectContaining({ name: 'crm_list_leads', ok: false })]);
    expect(f.reports.incomeStatement).not.toHaveBeenCalled();
    expect(out.tables).toEqual([]);
  });

  it('rejects an answer with a number no tool returned and falls back to the verified table', async () => {
    const { service } = setup(dePack, [
      toolTurn('get_cash_balance', {}),
      textTurn('Cash is 999999 EUR.'),
      textTurn('Still 888888 EUR.'),
    ]);
    const out = await service.chat(owner, plainToInstance(FinanceChatDto, { message: 'cash?' }), NOW);
    expect(out.abstained).toBe(true);
    expect(out.answer).toMatch(/Tabelle/);
    expect(out.tables[0].rows[0]).toMatchObject({ value: '1000.00' });
  });

  it('answer language: hint wins, pack is the default, bad hint fails DTO validation', async () => {
    expect((await setup(dePack, []).service.context(owner, 'en')).language).toBe('en');
    expect((await setup(dePack, []).service.context(owner)).language).toBe('de');
    expect((await setup(null, []).service.context(owner)).language).toBe('fa');
    const bad = plainToInstance(FinanceChatDto, { message: 'x', language: 'xx' });
    expect((await validate(bad)).length).toBeGreaterThan(0);
    const ok = plainToInstance(FinanceChatDto, { message: 'x', language: 'de' });
    expect(await validate(ok)).toHaveLength(0);
  });

  it('EU routing: a DE company is routed to EU-resident providers only when the EU profile is on', async () => {
    const on = setup(dePack, [textTurn('ok')]);
    const llmStub = { euProfileActive: () => true };
    const f = build();
    const turns = { complete: jest.fn().mockResolvedValue(textTurn('ok')) };
    const limiter = new AssistantRateLimiterService();
    const entitlements = {
      consume: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const service = new FinanceAssistantService(new AssistantService(turns as never, {} as never, limiter, undefined, entitlements as never), f.tools, limiter, { resolveForTenant: jest.fn().mockResolvedValue(dePack) } as never, undefined, llmStub as never);
    await service.chat(owner, plainToInstance(FinanceChatDto, { message: 'hi' }), NOW);
    expect(turns.complete.mock.calls[0][4]).toEqual({ euTenant: true });
    expect(service.voiceAvailable(buildFinanceContext(owner, dePack))).toBe(false);
    expect(service.voiceAvailable(buildFinanceContext(owner, irPack))).toBe(true);
    await expect(service.transcribe(owner, { buffer: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32)]), size: 44 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    // Without the EU profile the standard routing applies (no routing options).
    await on.service.chat(owner, plainToInstance(FinanceChatDto, { message: 'hi' }), NOW);
    expect(on.llm.complete.mock.calls[0][4]).toBeUndefined();
  });

  it('uses the pack attached by the country pack interceptor, and refuses a country without a pack', async () => {
    const attached = { ...(owner as object), countryPack: dePack } as never;
    const { service, packs } = setup(irPack, []);
    expect((await service.context(attached)).currency).toBe('EUR');
    expect(packs.resolveForTenant).not.toHaveBeenCalled();
    const { CountryPackNotFoundError } = jest.requireActual('../../country_packs/country-pack.types');
    packs.resolveForTenant.mockRejectedValueOnce(new CountryPackNotFoundError('no pack'));
    await expect(service.context(owner)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers the rate limit in the language of the user', async () => {
    process.env.ASSISTANT_RATE_LIMIT_PER_HOUR = '1';
    try {
      const f = build();
      const limiter = new AssistantRateLimiterService({ get: (k: string) => process.env[k] } as never);
      const llm = { complete: jest.fn().mockResolvedValue(textTurn('ok')) };
      const entitlements = {
        consume: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
      };
      const service = new FinanceAssistantService(new AssistantService(llm as never, {} as never, limiter, undefined, entitlements as never), f.tools, limiter, { resolveForTenant: jest.fn().mockResolvedValue(dePack) } as never);
      const dto = plainToInstance(FinanceChatDto, { message: 'hi' });
      await service.chat(owner, dto, NOW);
      await expect(service.chat(owner, dto, NOW)).rejects.toMatchObject({ status: 429, response: { message: expect.stringContaining('Fragenlimit'), retryAfterSeconds: expect.any(Number) } });
    } finally {
      delete process.env.ASSISTANT_RATE_LIMIT_PER_HOUR;
    }
  });

  describe('voice transcription', () => {
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32)]);

    it('transcribes sniffed audio with the language of the pack and trims the text', async () => {
      const { service, capture } = setup(dePack, []);
      const out = await service.transcribe(owner, { buffer: wav, size: wav.length });
      expect(out).toEqual({ text: 'what was our profit today?' });
      expect(capture.transcribe).toHaveBeenCalledWith(wav, 'wav', 'de');
    });

    it('rejects missing, oversized and non-audio uploads before any provider call', async () => {
      const { service, capture } = setup(dePack, []);
      await expect(service.transcribe(owner, undefined)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.transcribe(owner, { buffer: wav, size: 5 * 1024 * 1024 })).rejects.toBeInstanceOf(BadRequestException);
      const text = Buffer.from('this is plainly not audio data at all');
      await expect(service.transcribe(owner, { buffer: text, size: text.length })).rejects.toBeInstanceOf(BadRequestException);
      expect(capture.transcribe).not.toHaveBeenCalled();
    });

    it('has its own rate bucket: voice calls do not use up chat questions', async () => {
      const limiter = new AssistantRateLimiterService({ get: () => '2' } as never);
      await limiter.consume('tenant-a', Date.now(), 'voice');
      await limiter.consume('tenant-a', Date.now(), 'voice');
      await expect(limiter.consume('tenant-a', Date.now(), 'voice')).rejects.toMatchObject({ status: 429 });
      await expect(limiter.consume('tenant-a')).resolves.toBeUndefined();
    });

    it('is unavailable (503) when no speech provider is wired', async () => {
      const f = build();
      const limiter = new AssistantRateLimiterService();
      const service = new FinanceAssistantService({} as never, f.tools, limiter, undefined, undefined);
      await expect(service.transcribe(owner, { buffer: wav, size: wav.length })).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });
});
