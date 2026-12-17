import * as path from 'path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AiDataPolicy, loadAiDataPolicy, PolicyMode } from '../../ai_policy/ai-data-policy';
import { MCP_ERP_TOOLS } from '../../assistant/mcp/mcp-tool-registry.service';
import { McpToolDefinition } from '../../assistant/mcp/mcp-protocol.types';
import {
  CountryPackExtensions2027,
  DE_PACK_EXTENSION_2027,
  MY_PACK_EXTENSION_2027,
} from '../../country_packs/country-pack-2027-extensions';
import { CountryPack } from '../../country_packs/country-pack.types';
import { DEFAULT_AGENT_BUDGET, StepBudgetLimits } from '../../durable_workflows/step-budget.policy';
import {
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  MAX_RATE_LIMIT_PER_MINUTE,
  RATE_WINDOW_SECONDS,
  TOKEN_PREFIX,
} from '../constants/public-api.constants';
import {
  AI_MANIFEST_PROTOCOLS,
  AI_MANIFEST_REQUIRED_HEADERS,
  AiAgentManifest,
  AiManifestCountryPackDescriptor,
  AiManifestToolDescriptor,
  BuildAiAgentManifestOptions,
} from './ai-agent-manifest.types';

export const AI_MANIFEST_POLICY = 'AI_MANIFEST_POLICY';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_SECRET_KEYS = /(?:secret|password|passwd|private_?key|api_?key|access_?token|refresh_?token|bearer_?token|credentials)/i;

function assertSecretFree(value: unknown, trail = 'manifest'): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertSecretFree(item, `${trail}[${idx}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.test(key)) {
        throw new Error(`AI manifest safety violation: forbidden key "${key}" at ${trail}`);
      }
      assertSecretFree(val, `${trail}.${key}`);
    }
  }
}

function resolveCountryPackDescriptor(
  pack?: CountryPack,
  explicitExt2027?: CountryPackExtensions2027,
): AiManifestCountryPackDescriptor | null {
  if (!pack && !explicitExt2027) {
    return null;
  }
  const code = pack?.country ?? explicitExt2027?.packCode ?? 'CUSTOM';
  const ext2027 =
    explicitExt2027 ??
    (code === 'DE' ? DE_PACK_EXTENSION_2027 : code === 'MY' ? MY_PACK_EXTENSION_2027 : null);

  return {
    countryCode: code,
    version: pack?.version ?? '2027.1.0',
    status: pack?.status ?? 'production',
    currencyCode: pack?.locale.currency.code ?? (code === 'DE' ? 'EUR' : code === 'MY' ? 'MYR' : 'IRR'),
    currencyMinorUnits: pack?.locale.currency.minorUnits ?? 2,
    primaryCalendar: pack?.calendars.primary ?? 'gregorian',
    direction: pack?.locale.direction ?? 'ltr',
    timeZone: pack?.locale.timeZone ?? 'UTC',
    eInvoiceScheme: pack?.eInvoice?.scheme ?? ext2027?.eInvoicing.standard ?? null,
    hasPayrollRules: Boolean(pack?.payroll),
    paymentRailIds: pack?.paymentRails?.map((r) => r.id) ?? [...(ext2027?.eInvoicing.paymentRails ?? [])],
    extensions: pack?.extensions ?? null,
    extensions2027: ext2027,
  };
}

function clampRateLimit(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_RATE_LIMIT_PER_MINUTE;
  }
  const whole = Math.trunc(requested);
  if (whole < 1) return 1;
  return Math.min(whole, MAX_RATE_LIMIT_PER_MINUTE);
}

function toManifestTool(tool: McpToolDefinition): AiManifestToolDescriptor {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    module: tool.module,
    mode: tool.annotations.readOnlyHint ? 'read' : 'propose',
    requiredScope: tool.requiredScope,
    dataClass: tool.dataClass,
    requiresIdempotencyKey: tool.requiresIdempotencyKey,
    requiresHumanConfirmation: tool.annotations.requiresHumanConfirmation,
    annotations: tool.annotations,
    inputSchema: tool.inputSchema,
  };
}

function toolMatchesCapabilities(
  tool: McpToolDefinition,
  grantedScopes?: readonly string[],
  entitledModules?: readonly string[],
): boolean {
  if (entitledModules && !entitledModules.includes(tool.module)) {
    return false;
  }
  if (grantedScopes) {
    const accepted = tool.acceptedScopes ?? [tool.requiredScope];
    return accepted.some((s) => grantedScopes.includes(s));
  }
  return true;
}

/**
 * Pure builder producing a secret-free, tenant-capability-aware AI Agent Discovery Manifest.
 */
export function buildAiAgentManifest(
  options: BuildAiAgentManifestOptions,
  basePolicy?: AiDataPolicy,
  catalog: readonly McpToolDefinition[] = MCP_ERP_TOOLS,
): AiAgentManifest {
  if (!options.tenantId || !UUID_RE.test(options.tenantId.trim())) {
    throw new Error('AiAgentManifest requires a valid tenantId UUID.');
  }

  const loadedPolicy =
    basePolicy ??
    loadAiDataPolicy([
      path.resolve(process.cwd(), 'config/models.yaml'),
      path.resolve(process.cwd(), '../../config/models.yaml'),
    ]);

  const scopedPolicy = loadedPolicy.forTenant({
    isEuTenant: options.isEuTenant,
    isTaxAdvisor: options.isTaxAdvisor,
  });

  const dataPolicyMode: PolicyMode =
    scopedPolicy.mode === 'eu_tenant'
      ? 'eu_tenant'
      : options.dataPolicyMode ?? scopedPolicy.mode;

  const stepBudget: StepBudgetLimits = {
    maxSteps: options.stepBudget?.maxSteps ?? DEFAULT_AGENT_BUDGET.maxSteps,
    maxDurationMs: options.stepBudget?.maxDurationMs ?? DEFAULT_AGENT_BUDGET.maxDurationMs,
    maxExternalCalls: options.stepBudget?.maxExternalCalls ?? DEFAULT_AGENT_BUDGET.maxExternalCalls,
    maxTokenBudget: options.stepBudget?.maxTokenBudget ?? DEFAULT_AGENT_BUDGET.maxTokenBudget,
  };

  const tools = catalog
    .filter((t) => toolMatchesCapabilities(t, options.grantedScopes, options.entitledModules))
    .map(toManifestTool);

  const manifest: AiAgentManifest = {
    schemaVersion: '2026-12-01',
    generatedAtIso: (options.now ?? new Date()).toISOString(),
    tenantId: options.tenantId.trim(),
    service: {
      name: 'roxira-enterprise-hub',
      apiBasePath: '/api/v1',
      mcpEndpoint: '/api/v1/mcp',
      openApiEndpoint: '/api/v1/openapi.json',
    },
    protocols: [...AI_MANIFEST_PROTOCOLS],
    requiredHeaders: [...AI_MANIFEST_REQUIRED_HEADERS],
    authentication: {
      scheme: 'Bearer',
      tokenPrefix: `${TOKEN_PREFIX}_`,
      tenantBound: true,
      actorTypeHeaderValue: 'ai',
    },
    dataPolicyMode,
    euResidencyRequired: dataPolicyMode === 'eu_tenant',
    rateLimits: {
      requestsPerMinute: clampRateLimit(options.rateLimitPerMinute),
      maxRequestsPerMinute: MAX_RATE_LIMIT_PER_MINUTE,
      windowSeconds: RATE_WINDOW_SECONDS,
    },
    stepBudget,
    safetyRules: {
      moneyRepresentation: 'bigint_minor_units_string',
      writeExecutionMode: 'signed_proposal_only',
      proposalSignatureScheme: 'RFC8785-JCS+HMAC-SHA256',
      idempotencyConflictHttpStatus: 409,
      errorEnvelopeFormat: 'rfc9457_self_healing',
      failClosedOnMissingTenantOrScope: true,
      aiIdentityCannotPostDirectly: true,
    },
    countryPack: resolveCountryPackDescriptor(options.countryPack, options.countryPackExtensions2027),
    tools,
  };

  assertSecretFree(manifest);
  return manifest;
}

@Injectable()
export class AiAgentManifestBuilder {
  private readonly policy: AiDataPolicy;

  constructor(@Optional() @Inject(AI_MANIFEST_POLICY) policy?: AiDataPolicy) {
    this.policy =
      policy ??
      loadAiDataPolicy([
        path.resolve(process.cwd(), 'config/models.yaml'),
        path.resolve(process.cwd(), '../../config/models.yaml'),
      ]);
  }

  build(options: BuildAiAgentManifestOptions): AiAgentManifest {
    return buildAiAgentManifest(options, this.policy, MCP_ERP_TOOLS);
  }
}
