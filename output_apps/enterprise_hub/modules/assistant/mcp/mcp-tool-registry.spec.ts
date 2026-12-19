import * as crypto from 'crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { TenantScope } from '../../access/services/tenant-scope';
import { DE_PACK_EXTENSION_2027 } from '../../country_packs/country-pack-2027-extensions';
import { AgentStepBudgetTracker } from '../../durable_workflows/step-budget.policy';
import {
  AiExecutionContext,
  InMemoryMcpIdempotencyStore,
  JSON_RPC_ERROR_CODES,
  McpErpReadPort,
  McpSignedProposalEnvelope,
} from './mcp-protocol.types';
import { McpToolRegistryService } from './mcp-tool-registry.service';

// Placeholder UUID used strictly for isolated unit tests.
const TENANT_UUID = '11111111-2222-4333-8444-555555555555';
const SECRET = crypto.randomBytes(32).toString('hex');

function makeContext(overrides: Partial<AiExecutionContext> = {}): AiExecutionContext {
  const tenantId = overrides.tenantId ?? TENANT_UUID;
  return {
    tenantId,
    actorUserId: 'ai:copilot-router',
    actorType: 'ai',
    scopes: [
      'accounting:read',
      'accounting:propose',
      'invoices:read',
      'invoices:propose',
      'items:read',
      'hr:read',
      'hr:propose',
      'country_packs:read',
    ],
    policyTier: 'production',
    providerClass: 'no_log',
    stepBudget: new AgentStepBudgetTracker(tenantId, { maxSteps: 10 }),
    nowMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeFakeTenantScope(): { scope: TenantScope; runSpy: jest.Mock } {
  const runSpy = jest.fn(async (_tenantId: string, fn: (manager: unknown) => Promise<unknown>) =>
    fn({ query: jest.fn() }),
  );
  const scope = { run: runSpy } as unknown as TenantScope;
  return { scope, runSpy };
}

function makeReadPort(): McpErpReadPort {
  return {
    getTrialBalance: jest.fn(async () => ({
      currencyCode: 'IRR',
      balanced: true,
      totalDebitMinor: 900719925474099312n,
      totalCreditMinor: 900719925474099312n,
      rows: [
        {
          accountCode: '1110',
          accountName: 'Cash and Bank',
          accountType: 'ASSET',
          currencyCode: 'IRR',
          debitMinor: 900719925474099312n,
          creditMinor: 0n,
          balanceMinor: 900719925474099312n,
        },
        {
          accountCode: '3110',
          accountName: 'Capital',
          accountType: 'EQUITY',
          currencyCode: 'IRR',
          debitMinor: 0n,
          creditMinor: 900719925474099312n,
          balanceMinor: -900719925474099312n,
        },
      ],
    })),
    getAccountLedger: jest.fn(async (_t, accountCode) => ({
      accountCode,
      accountName: 'Cash',
      currencyCode: 'IRR',
      openingBalanceMinor: 500000n,
      closingBalanceMinor: 900719925474599312n,
      entries: [
        {
          entryNumber: 'JV-001',
          dateIso: '2026-12-01',
          description: 'Capital injection',
          debitMinor: 900719925474099312n,
          creditMinor: 0n,
          runningBalanceMinor: 900719925474599312n,
        },
      ],
    })),
    getPeriodStatus: jest.fn(async (_t, asOfDate) => ({
      asOfDate: asOfDate ?? '2026-12-17',
      locked: false,
      activeLocks: [],
    })),
    getSalesSummary: jest.fn(async () => ({
      fromDate: '2026-12-01',
      toDate: '2026-12-17',
      byCurrency: [
        {
          currencyCode: 'EUR',
          invoiceCount: 4,
          totalMinor: 250000n,
          vatMinor: 47500n,
        },
      ],
    })),
    getStockSummary: jest.fn(async () => ({
      totalItems: 1,
      lowStockCount: 1,
      items: [
        {
          sku: 'SKU-100',
          name: 'Server Rack',
          warehouseId: 1,
          // Quantities are base-10 decimal strings (never JS floats).
          quantity: '3.00',
          minQuantity: '5.00',
          lowStock: true,
          fifoValuationMinor: 900719925474099999n,
          currencyCode: 'IRR',
        },
      ],
    })),
    getTaxAndHrCalendar: jest.fn(async () => ({
      fiscalYear: 2026,
      month: 12,
      entries: [
        {
          id: 'vat-q4',
          title: 'Quarterly VAT Filing',
          regime: 'VAT',
          dueDateIso: '2027-01-15',
          period: '2026-Q4',
          mandatory: true,
        },
      ],
    })),
  };
}

describe('McpToolRegistryService (Zero-Trust ERP MCP Fabric)', () => {
  it('handles JSON-RPC initialize, tools/list, and resources/list with scope filtering', async () => {
    const { scope } = makeFakeTenantScope();
    const service = new McpToolRegistryService(scope, makeReadPort(), {
      proposalSigningSecret: SECRET,
    });
    const ctx = makeContext({ scopes: ['accounting:read', 'country_packs:read'] });

    const initRes = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06' },
      },
      ctx,
    );
    expect('result' in initRes).toBe(true);
    if ('result' in initRes) {
      expect(initRes.result).toMatchObject({
        protocolVersion: '2025-06',
        serverInfo: { name: 'roxira-erp-mcp-fabric' },
      });
    }

    const listRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ctx,
    );
    expect('result' in listRes).toBe(true);
    if ('result' in listRes) {
      const names = (listRes.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(names).toEqual([
        'accounting_get_trial_balance',
        'accounting_get_account_ledger',
        'accounting_get_period_status',
        'country_pack_get_capabilities',
      ]);
      expect(names).not.toContain('propose_journal_entry');
    }

    const resourcesRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 3, method: 'resources/list' },
      ctx,
    );
    expect('result' in resourcesRes).toBe(true);
    if ('result' in resourcesRes) {
      const uris = (resourcesRes.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
      expect(uris).toContain('roxira://erp/manifest');
      expect(uris).toContain('roxira://erp/accounting/periods');
      expect(uris).not.toContain('roxira://erp/tax/calendar');
    }
  });

  it('fails closed (-32001 / 403) when tenantId is empty/invalid, actorType is not ai, or scope is missing', async () => {
    const { scope, runSpy } = makeFakeTenantScope();
    const port = makeReadPort();
    const service = new McpToolRegistryService(scope, port, { proposalSigningSecret: SECRET });

    const emptyTenantRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      makeContext({ tenantId: '' }),
    );
    expect('error' in emptyTenantRes).toBe(true);
    if ('error' in emptyTenantRes) {
      expect(emptyTenantRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(emptyTenantRes.error.data).toMatchObject({ status: 403, code: 'INVALID_TENANT_CONTEXT' });
    }

    const nonAiRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      makeContext({ actorType: 'human' as unknown as 'ai' }),
    );
    expect('error' in nonAiRes).toBe(true);
    if ('error' in nonAiRes) {
      expect(nonAiRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(nonAiRes.error.data).toMatchObject({ status: 403, code: 'INVALID_ACTOR_TYPE' });
    }

    const missingScopeRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      makeContext({ scopes: ['items:read'] }),
    );
    expect('error' in missingScopeRes).toBe(true);
    if ('error' in missingScopeRes) {
      expect(missingScopeRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(missingScopeRes.error.data).toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE' });
    }

    expect(runSpy).not.toHaveBeenCalled();
    expect(port.getTrialBalance).not.toHaveBeenCalled();
  });

  it('executes read tools inside TenantScope and serializes BIGINT minor units as exact strings', async () => {
    const { scope, runSpy } = makeFakeTenantScope();
    const port = makeReadPort();
    const service = new McpToolRegistryService(scope, port, { proposalSigningSecret: SECRET });
    const ctx = makeContext({ countryPackExtensions2027: DE_PACK_EXTENSION_2027 });

    const tbRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      ctx,
    );
    expect(runSpy).toHaveBeenCalledWith(TENANT_UUID, expect.any(Function));
    expect('result' in tbRes).toBe(true);
    if ('result' in tbRes) {
      const sc = (tbRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      expect(sc.totalDebit).toEqual({ minorUnits: '900719925474099312', currencyCode: 'IRR' });
      expect((sc.rows as Array<{ balance: { minorUnits: string } }>)[1].balance.minorUnits).toBe('-900719925474099312');
    }

    const stockRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'inventory_get_stock_summary', arguments: { lowStockOnly: true } } },
      ctx,
    );
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenNthCalledWith(2, TENANT_UUID, expect.any(Function));
    expect('result' in stockRes).toBe(true);
    if ('result' in stockRes) {
      const sc = (stockRes.result as { structuredContent: { items: Array<{ fifoValuation: { minorUnits: string } }> } }).structuredContent;
      expect(sc.items[0].fifoValuation.minorUnits).toBe('900719925474099999');
    }

    const packRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'country_pack_get_capabilities', arguments: { packCode: 'DE' } } },
      ctx,
    );
    expect('result' in packRes).toBe(true);
    if ('result' in packRes) {
      const sc = (packRes.result as { structuredContent: { countryCode: string; extensions2027: { fxValuation: { standard: string } } } }).structuredContent;
      expect(sc.countryCode).toBe('DE');
      expect(sc.extensions2027.fxValuation.standard).toBe('HGB_256A');
    }
  });

  it('fails closed when TenantScope is unavailable for read and write tools', async () => {
    const service = new McpToolRegistryService(undefined as unknown as TenantScope, makeReadPort(), {
      proposalSigningSecret: SECRET,
    });
    const readRes = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 25, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      makeContext(),
    );
    expect('error' in readRes).toBe(true);
    if ('error' in readRes) {
      expect(readRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(readRes.error.data).toMatchObject({ status: 403, code: 'TENANT_SCOPE_UNAVAILABLE' });
    }

    const writeRes = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 26,
        method: 'tools/call',
        params: {
          name: 'propose_journal_entry',
          arguments: {
            description: 'Should fail without TenantScope',
            lines: [
              { accountCode: '1110', debitMinor: '100' },
              { accountCode: '3110', creditMinor: '100' },
            ],
          },
        },
      },
      makeContext({ idempotencyKey: 'idem-no-scope' }),
    );
    expect('error' in writeRes).toBe(true);
    if ('error' in writeRes) {
      expect(writeRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(writeRes.error.data).toMatchObject({ status: 403, code: 'TENANT_SCOPE_UNAVAILABLE' });
    }
  });

  it('signs propose_journal_entry via JCS+HMAC-SHA256, verifies once, rejects tamper (403) and nonce replay (409)', async () => {
    const { scope } = makeFakeTenantScope();
    const service = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: SECRET });
    const ctx = makeContext({ idempotencyKey: 'idem-je-001' });

    const res = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'propose_journal_entry',
          arguments: {
            description: 'Record capital contribution',
            currencyCode: 'IRR',
            lines: [
              { accountCode: '1110', debitMinor: '900719925474099312', costCenterCode: 'KOST1' },
              { accountCode: '3110', creditMinor: '900719925474099312' },
            ],
          },
        },
      },
      ctx,
    );

    expect('result' in res).toBe(true);
    if (!('result' in res)) return;
    const envelope = (res.result as { structuredContent: McpSignedProposalEnvelope }).structuredContent;
    expect(envelope.requiresHumanConfirmation).toBe(true);
    expect(envelope.executionMode).toBe('human_rbac_or_durable_workflow');
    expect(envelope.proposal.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(envelope.domainPayload).toMatchObject({
      totalDebitMinor: '900719925474099312',
      totalCreditMinor: '900719925474099312',
    });

    // Tampered grandTotalMinor must be rejected with ForbiddenException
    const tamperedProposal = {
      ...envelope,
      proposal: { ...envelope.proposal, grandTotalMinor: '1' },
    };
    await expect(service.verifyProposalEnvelope(tamperedProposal, ctx)).rejects.toThrow(ForbiddenException);

    // Tampered domainPayload must be rejected
    const tamperedDomain = {
      ...envelope,
      domainPayload: { ...(envelope.domainPayload as object), description: 'Tampered' },
    };
    await expect(
      service.verifyProposalEnvelope(
        { ...tamperedDomain, proposal: { ...envelope.proposal, nonce: 'fresh-for-domain-check' } },
        ctx,
      ),
    ).rejects.toThrow();

    // Valid envelope verifies once
    await expect(service.verifyProposalEnvelope(envelope, ctx)).resolves.toMatchObject({
      idempotencyKey: 'idem-je-001',
    });

    // Replay with same nonce must fail with ConflictException (409)
    await expect(service.verifyProposalEnvelope(envelope, ctx)).rejects.toThrow(ConflictException);
  });

  it('recomputes propose_sales_invoice totals in BIGINT and enforces idempotency conflict (409)', async () => {
    const { scope } = makeFakeTenantScope();
    const service = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: SECRET });
    const ctx = makeContext({
      idempotencyKey: 'idem-inv-001',
      countryPackExtensions2027: DE_PACK_EXTENSION_2027,
    });

    const first = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'propose_sales_invoice',
          arguments: {
            buyerName: 'Acme GmbH',
            currencyCode: 'EUR',
            issueDate: '2026-12-17',
            paymentMeansCode: '58',
            lines: [
              {
                description: 'Enterprise License',
                quantity: '2.50',
                unitPriceMinor: '10000',
                vatAmountMinor: '4750',
              },
            ],
          },
        },
      },
      ctx,
    );

    expect('result' in first).toBe(true);
    if ('result' in first) {
      const env = (first.result as { structuredContent: McpSignedProposalEnvelope<Record<string, unknown>> }).structuredContent;
      expect(env.domainPayload.netTotalMinor).toBe('25000');
      expect(env.domainPayload.vatTotalMinor).toBe('4750');
      expect(env.domainPayload.grossTotalMinor).toBe('29750');
      expect(env.proposal.grandTotalMinor).toBe('29750');
    }

    // Same idempotencyKey + identical payload replays cached envelope
    const replay = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'propose_sales_invoice',
          arguments: {
            buyerName: 'Acme GmbH',
            currencyCode: 'EUR',
            issueDate: '2026-12-17',
            paymentMeansCode: '58',
            lines: [
              {
                description: 'Enterprise License',
                quantity: '2.50',
                unitPriceMinor: '10000',
                vatAmountMinor: '4750',
              },
            ],
          },
        },
      },
      ctx,
    );
    expect('result' in replay).toBe(true);

    // Same idempotencyKey + modified payload returns 409 conflict
    const conflict = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'propose_sales_invoice',
          arguments: {
            buyerName: 'Different Buyer GmbH',
            currencyCode: 'EUR',
            issueDate: '2026-12-17',
            lines: [{ description: 'Enterprise License', quantity: '1', unitPriceMinor: '10000' }],
          },
        },
      },
      ctx,
    );
    expect('error' in conflict).toBe(true);
    if ('error' in conflict) {
      expect(conflict.error.code).toBe(JSON_RPC_ERROR_CODES.IDEMPOTENCY_CONFLICT);
      expect(conflict.error.data).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', retryable: false });
    }
  });

  it('enforces AiDataPolicy (eu_tenant rejects may_log) and AgentStepBudgetTracker exhaustion', async () => {
    const { scope } = makeFakeTenantScope();
    const service = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: SECRET });

    // EU tenant with may_log providerClass must fail closed on personal data (propose_leave_request)
    const euCtx = makeContext({
      policyTier: 'eu_tenant',
      providerClass: 'may_log',
      idempotencyKey: 'idem-hr-1',
    });
    const policyFail = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: {
          name: 'propose_leave_request',
          arguments: {
            employeeId: 7,
            leaveType: 'ANNUAL',
            startDate: '2026-12-20',
            endDate: '2026-12-21',
            days: 2,
          },
        },
      },
      euCtx,
    );
    expect('error' in policyFail).toBe(true);
    if ('error' in policyFail) {
      expect(policyFail.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
      expect(policyFail.error.data).toMatchObject({ status: 403, code: 'AI_DATA_POLICY_VIOLATION' });
    }

    // Step budget exhaustion refusal
    const tightBudget = new AgentStepBudgetTracker(TENANT_UUID, { maxSteps: 1 });
    const budgetCtx = makeContext({ stepBudget: tightBudget });
    const okCall = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'accounting_get_period_status', arguments: {} } },
      budgetCtx,
    );
    expect('result' in okCall).toBe(true);

    const exhaustedCall = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'accounting_get_period_status', arguments: {} } },
      budgetCtx,
    );
    expect('error' in exhaustedCall).toBe(true);
    if ('error' in exhaustedCall) {
      expect(exhaustedCall.error.code).toBe(JSON_RPC_ERROR_CODES.BUDGET_EXHAUSTED);
      expect(exhaustedCall.error.data).toMatchObject({
        status: 429,
        code: 'BUDGET_EXCEEDED_STEPS',
        retryable: false,
      });
    }
  });

  it('returns RFC 9457 self-healing error envelopes for float money inputs and unbalanced journals', async () => {
    const { scope } = makeFakeTenantScope();
    const service = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: SECRET });
    const ctx = makeContext({ idempotencyKey: 'idem-bad-1' });

    const floatRes = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 60,
        method: 'tools/call',
        params: {
          name: 'propose_sales_invoice',
          arguments: {
            buyerName: 'Test Buyer',
            currencyCode: 'EUR',
            issueDate: '2026-12-17',
            lines: [{ description: 'Item', quantity: '1', unitPriceMinor: 19.99 }],
          },
        },
      },
      ctx,
    );
    expect('error' in floatRes).toBe(true);
    if ('error' in floatRes) {
      expect(floatRes.error.data).toMatchObject({
        status: 400,
        code: 'INVALID_MINOR_UNIT_MONEY',
        field: 'lines[0].unitPriceMinor',
        retryable: true,
      });
      expect((floatRes.error.data as { suggestedFix: string }).suggestedFix.length).toBeGreaterThan(10);
    }

    const unbalancedRes = await service.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 61,
        method: 'tools/call',
        params: {
          name: 'propose_journal_entry',
          arguments: {
            description: 'Unbalanced entry',
            lines: [
              { accountCode: '1110', debitMinor: '1000' },
              { accountCode: '3110', creditMinor: '900' },
            ],
          },
        },
      },
      ctx,
    );
    expect('error' in unbalancedRes).toBe(true);
    if ('error' in unbalancedRes) {
      expect(unbalancedRes.error.data).toMatchObject({
        status: 422,
        code: 'JOURNAL_UNBALANCED',
        field: 'lines',
        retryable: true,
      });
    }
  });

  it('rejects missing signing secret, numeric quantities, missing issueDate, and non-object arguments', async () => {
    const prevEnvSecret = process.env.COPILOT_PROPOSAL_SECRET;
    delete process.env.COPILOT_PROPOSAL_SECRET;
    try {
      const { scope } = makeFakeTenantScope();
      const unconfigured = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: '   ' });
      const ctx = makeContext({ idempotencyKey: 'idem-no-secret' });

      const noSecretRes = await unconfigured.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 70,
          method: 'tools/call',
          params: {
            name: 'propose_journal_entry',
            arguments: {
              description: 'Unconfigured signing key',
              lines: [
                { accountCode: '1110', debitMinor: '100' },
                { accountCode: '3110', creditMinor: '100' },
              ],
            },
          },
        },
        ctx,
      );
      expect('error' in noSecretRes).toBe(true);
      if ('error' in noSecretRes) {
        expect(noSecretRes.error.code).toBe(JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN);
        expect(noSecretRes.error.data).toMatchObject({ status: 403, code: 'MISSING_SIGNING_SECRET' });
      }

      const configured = new McpToolRegistryService(scope, makeReadPort(), { proposalSigningSecret: SECRET });

      // Default initialize protocolVersion matches documented 2025-06-18
      const initDefault = await configured.handleJsonRpc(
        { jsonrpc: '2.0', id: 71, method: 'initialize', params: {} },
        ctx,
      );
      expect('result' in initDefault).toBe(true);
      if ('result' in initDefault) {
        expect((initDefault.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
      }

      // Non-object params.arguments rejected before dispatch
      const badArgsRes = await configured.handleJsonRpc(
        { jsonrpc: '2.0', id: 72, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: [] } },
        ctx,
      );
      expect('error' in badArgsRes).toBe(true);
      if ('error' in badArgsRes) {
        expect(badArgsRes.error.data).toMatchObject({ status: 400, code: 'INVALID_TOOL_ARGUMENTS' });
      }

      // JSON number quantity rejected (zero float coercion)
      const numQtyRes = await configured.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 73,
          method: 'tools/call',
          params: {
            name: 'propose_sales_invoice',
            arguments: {
              buyerName: 'Test Buyer',
              currencyCode: 'EUR',
              issueDate: '2026-12-17',
              lines: [{ description: 'Item', quantity: 2.5, unitPriceMinor: '10000' }],
            },
          },
        },
        makeContext({ idempotencyKey: 'idem-num-qty' }),
      );
      expect('error' in numQtyRes).toBe(true);
      if ('error' in numQtyRes) {
        expect(numQtyRes.error.data).toMatchObject({ status: 400, code: 'INVALID_QUANTITY', field: 'lines[0].quantity' });
      }

      // Missing issueDate rejected on propose_sales_invoice
      const missingDateRes = await configured.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 74,
          method: 'tools/call',
          params: {
            name: 'propose_sales_invoice',
            arguments: {
              buyerName: 'Test Buyer',
              currencyCode: 'EUR',
              lines: [{ description: 'Item', quantity: '1', unitPriceMinor: '10000' }],
            },
          },
        },
        makeContext({ idempotencyKey: 'idem-no-date' }),
      );
      expect('error' in missingDateRes).toBe(true);
      if ('error' in missingDateRes) {
        expect(missingDateRes.error.data).toMatchObject({
          status: 400,
          code: 'MISSING_REQUIRED_FIELD',
          field: 'issueDate',
        });
      }

      // Exact half-up BigInt rounding: 1001 * 1.05 = 1051.05 -> 1051; 10 * 1.05 = 10.50 -> 11
      const roundRes = await configured.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 75,
          method: 'tools/call',
          params: {
            name: 'propose_sales_invoice',
            arguments: {
              buyerName: 'Rounding GmbH',
              currencyCode: 'EUR',
              issueDate: '2026-12-17',
              lines: [
                { description: 'Line A', quantity: '1.05', unitPriceMinor: '1001' },
                { description: 'Line B', quantity: '1.05', unitPriceMinor: '10' },
              ],
            },
          },
        },
        makeContext({ idempotencyKey: 'idem-round-half-up' }),
      );
      expect('result' in roundRes).toBe(true);
      if ('result' in roundRes) {
        const env = (roundRes.result as { structuredContent: McpSignedProposalEnvelope<Record<string, unknown>> })
          .structuredContent;
        expect(env.domainPayload.netTotalMinor).toBe('1062');
      }
    } finally {
      if (prevEnvSecret === undefined) {
        delete process.env.COPILOT_PROPOSAL_SECRET;
      } else {
        process.env.COPILOT_PROPOSAL_SECRET = prevEnvSecret;
      }
    }
  });

  it('InMemoryMcpIdempotencyStore enforces 409 conflict without overwriting and avoids colon key collisions', async () => {
    const store = new InMemoryMcpIdempotencyStore();
    const entryA = {
      fingerprint: 'fp-aaa',
      envelope: { idempotencyKey: 'k1' } as unknown as McpSignedProposalEnvelope<unknown>,
    };
    const entryB = {
      fingerprint: 'fp-bbb',
      envelope: { idempotencyKey: 'k1' } as unknown as McpSignedProposalEnvelope<unknown>,
    };

    await store.put('t1', 'a:b', 'c', entryA);
    // Different tuple containing colons must NOT collide with ('t1', 'a:b', 'c')
    await store.put('t1', 'a', 'b:c', entryB);
    expect((await store.get('t1', 'a:b', 'c'))?.fingerprint).toBe('fp-aaa');
    expect((await store.get('t1', 'a', 'b:c'))?.fingerprint).toBe('fp-bbb');

    // Same key + same fingerprint is idempotent
    await expect(store.put('t1', 'a:b', 'c', entryA)).resolves.toBeUndefined();

    // Same key + different fingerprint throws 409 McpProblemException and preserves original entry
    await expect(store.put('t1', 'a:b', 'c', entryB)).rejects.toMatchObject({
      jsonRpcCode: JSON_RPC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      problem: { status: 409, code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect((await store.get('t1', 'a:b', 'c'))?.fingerprint).toBe('fp-aaa');
  });

  it('returns a defined error.data object on internal errors', async () => {
    const { scope } = makeFakeTenantScope();
    const port = makeReadPort();
    (port.getTrialBalance as jest.Mock).mockRejectedValueOnce(new Error('DB connection lost'));
    const service = new McpToolRegistryService(scope, port, { proposalSigningSecret: SECRET });

    const res = await service.handleJsonRpc(
      { jsonrpc: '2.0', id: 80, method: 'tools/call', params: { name: 'accounting_get_trial_balance', arguments: {} } },
      makeContext(),
    );
    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error.code).toBe(JSON_RPC_ERROR_CODES.INTERNAL_ERROR);
      expect(res.error.data).toBeDefined();
      expect(res.error.data).toMatchObject({ status: 500, code: 'MCP_INTERNAL_ERROR' });
    }
  });
});
