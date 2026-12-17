import {
  DE_PACK_EXTENSION_2027,
  MY_PACK_EXTENSION_2027,
} from '../../country_packs/country-pack-2027-extensions';
import { CountryPack } from '../../country_packs/country-pack.types';
import { DEFAULT_AGENT_BUDGET } from '../../durable_workflows/step-budget.policy';
import { MAX_RATE_LIMIT_PER_MINUTE } from '../constants/public-api.constants';
import { AiAgentManifestBuilder, buildAiAgentManifest } from './ai-agent-manifest.builder';

const TENANT_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeDePack(): CountryPack {
  return {
    interfaceVersion: 1,
    version: '2027.1.0',
    country: 'DE',
    name: 'Germany',
    status: 'production',
    locale: {
      languages: ['de-DE', 'en'],
      direction: 'ltr',
      displayDigits: 'latn',
      currency: { code: 'EUR', minorUnits: 2 },
      timeZone: 'Europe/Berlin',
    },
    calendars: {
      primary: 'gregorian',
      fiscalYear: { calendar: 'gregorian', startMonth: 1, startDay: 1, labelBy: 'start' },
      weekendDays: [6, 7],
    },
    chartTemplates: [],
    taxRules: [],
    statutory: {
      knownKeys: () => [],
      valuesFor: async () => [],
    },
    paymentRails: [
      {
        id: 'sepa_ct',
        name: 'SEPA Credit Transfer',
        methods: ['SEPA_CT'],
        clearingRole: 'bank',
        defaultAccountCode: '1200',
      },
    ],
    eInvoice: {
      scheme: 'EN_16931_XRECHNUNG_3_0',
      map: (inv) => inv,
    },
    reportPack: [],
  };
}

describe('AiAgentManifestBuilder (AI Discovery Manifest)', () => {
  it('builds a secret-free discovery descriptor with required protocols, headers, and safety rules', () => {
    const builder = new AiAgentManifestBuilder();
    const manifest = builder.build({
      tenantId: TENANT_UUID,
      countryPack: makeDePack(),
      countryPackExtensions2027: DE_PACK_EXTENSION_2027,
      now: new Date('2026-12-17T12:00:00.000Z'),
    });

    expect(manifest.schemaVersion).toBe('2026-12-01');
    expect(manifest.generatedAtIso).toBe('2026-12-17T12:00:00.000Z');
    expect(manifest.protocols).toHaveLength(3);
    expect(manifest.protocols[0]).toBe('mcp-2025-06');
    expect(manifest.protocols[1]).toBe('openapi-3.1');
    expect(manifest.protocols[2]).toBe('roxira-jcs-proposal-v1');
    expect(manifest.requiredHeaders).toEqual([
      'Authorization',
      'X-Idempotency-Key',
      'X-Roxira-Actor-Type',
    ]);
    expect(manifest.safetyRules).toEqual({
      moneyRepresentation: 'bigint_minor_units_string',
      writeExecutionMode: 'signed_proposal_only',
      proposalSignatureScheme: 'RFC8785-JCS+HMAC-SHA256',
      idempotencyConflictHttpStatus: 409,
      errorEnvelopeFormat: 'rfc9457_self_healing',
      failClosedOnMissingTenantOrScope: true,
      aiIdentityCannotPostDirectly: true,
    });
    expect(manifest.stepBudget).toEqual(DEFAULT_AGENT_BUDGET);
    expect(manifest.countryPack).toMatchObject({
      countryCode: 'DE',
      currencyCode: 'EUR',
      currencyMinorUnits: 2,
      eInvoiceScheme: 'EN_16931_XRECHNUNG_3_0',
      paymentRailIds: ['sepa_ct'],
      extensions2027: { chartOfAccounts: 'SKR04' },
    });

    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toMatch(/secret|password|privateKey|rxk_[0-9a-f]/i);
  });

  it('forces eu_tenant dataPolicyMode for EU and tax-advisor tenants', () => {
    const euManifest = buildAiAgentManifest({
      tenantId: TENANT_UUID,
      isEuTenant: true,
      dataPolicyMode: 'test_accounts',
    });
    expect(euManifest.dataPolicyMode).toBe('eu_tenant');
    expect(euManifest.euResidencyRequired).toBe(true);

    const advisorManifest = buildAiAgentManifest({
      tenantId: TENANT_UUID,
      isTaxAdvisor: true,
    });
    expect(advisorManifest.dataPolicyMode).toBe('eu_tenant');
    expect(advisorManifest.euResidencyRequired).toBe(true);
  });

  it('filters advertised tools by grantedScopes and entitledModules and clamps rate limits', () => {
    const manifest = buildAiAgentManifest({
      tenantId: TENANT_UUID,
      grantedScopes: ['accounting:read', 'invoices:propose'],
      entitledModules: ['accounting', 'invoicing'],
      rateLimitPerMinute: 99_999,
      countryPackExtensions2027: MY_PACK_EXTENSION_2027,
    });

    expect(manifest.rateLimits.requestsPerMinute).toBe(MAX_RATE_LIMIT_PER_MINUTE);
    expect(manifest.countryPack).toMatchObject({
      countryCode: 'MY',
      currencyCode: 'MYR',
      eInvoiceScheme: 'MYINVOIS_UBL_2_1',
    });
    expect(manifest.tools.map((t) => t.name)).toEqual([
      'accounting_get_trial_balance',
      'accounting_get_account_ledger',
      'accounting_get_period_status',
      'propose_sales_invoice',
    ]);
  });

  it('fails closed on invalid or missing tenantId', () => {
    expect(() =>
      buildAiAgentManifest({
        tenantId: 'not-a-uuid',
      }),
    ).toThrow(/tenantId UUID/i);
  });
});
