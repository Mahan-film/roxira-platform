import { DataClass, PolicyMode } from '../../ai_policy/ai-data-policy';
import { CountryPackExtensions2027 } from '../../country_packs/country-pack-2027-extensions';
import { CountryPack, CountryPackExtensions } from '../../country_packs/country-pack.types';
import { StepBudgetLimits } from '../../durable_workflows/step-budget.policy';
import { McpJsonSchema, McpToolAnnotations } from '../../assistant/mcp/mcp-protocol.types';

export const PROTOCOL_MCP = 'mcp-2025-06' as const;
export const PROTOCOL_OPENAPI = 'openapi-3.1' as const;
export const PROTOCOL_ROXIRA_JCS = 'roxira-jcs-proposal-v1' as const;

export const AI_MANIFEST_PROTOCOLS = [
  PROTOCOL_MCP,
  PROTOCOL_OPENAPI,
  PROTOCOL_ROXIRA_JCS,
] as const;
export type AiManifestProtocol = (typeof AI_MANIFEST_PROTOCOLS)[number];

export const AI_MANIFEST_REQUIRED_HEADERS = [
  'Authorization',
  'X-Idempotency-Key',
  'X-Roxira-Actor-Type',
] as const;

export interface AiManifestCountryPackDescriptor {
  countryCode: string;
  version: string;
  status: string;
  currencyCode: string;
  currencyMinorUnits: number;
  primaryCalendar: string;
  direction: 'rtl' | 'ltr';
  timeZone: string;
  eInvoiceScheme: string | null;
  hasPayrollRules: boolean;
  paymentRailIds: string[];
  extensions: CountryPackExtensions | null;
  extensions2027: CountryPackExtensions2027 | null;
}

export interface AiManifestToolDescriptor {
  name: string;
  title: string;
  description: string;
  module: string;
  mode: 'read' | 'propose';
  requiredScope: string;
  dataClass: DataClass;
  requiresIdempotencyKey: boolean;
  requiresHumanConfirmation: boolean;
  annotations: McpToolAnnotations;
  inputSchema: McpJsonSchema;
}

export interface AiManifestSafetyRules {
  moneyRepresentation: 'bigint_minor_units_string';
  writeExecutionMode: 'signed_proposal_only';
  proposalSignatureScheme: 'RFC8785-JCS+HMAC-SHA256';
  idempotencyConflictHttpStatus: 409;
  errorEnvelopeFormat: 'rfc9457_self_healing';
  failClosedOnMissingTenantOrScope: true;
  aiIdentityCannotPostDirectly: true;
}

export interface AiAgentManifest {
  schemaVersion: '2026-12-01';
  generatedAtIso: string;
  tenantId: string;
  service: {
    name: 'roxira-enterprise-hub';
    apiBasePath: '/api/v1';
    mcpEndpoint: '/api/v1/mcp';
    openApiEndpoint: '/api/v1/openapi.json';
  };
  protocols: readonly AiManifestProtocol[];
  requiredHeaders: readonly string[];
  authentication: {
    scheme: 'Bearer';
    tokenPrefix: string;
    tenantBound: true;
    actorTypeHeaderValue: 'ai';
  };
  dataPolicyMode: PolicyMode;
  euResidencyRequired: boolean;
  rateLimits: {
    requestsPerMinute: number;
    maxRequestsPerMinute: number;
    windowSeconds: number;
  };
  stepBudget: StepBudgetLimits;
  safetyRules: AiManifestSafetyRules;
  countryPack: AiManifestCountryPackDescriptor | null;
  tools: AiManifestToolDescriptor[];
}

export interface BuildAiAgentManifestOptions {
  tenantId: string;
  dataPolicyMode?: PolicyMode;
  isEuTenant?: boolean;
  isTaxAdvisor?: boolean;
  grantedScopes?: readonly string[];
  entitledModules?: readonly string[];
  rateLimitPerMinute?: number;
  stepBudget?: Partial<StepBudgetLimits>;
  countryPack?: CountryPack;
  countryPackExtensions2027?: CountryPackExtensions2027;
  now?: Date;
}
