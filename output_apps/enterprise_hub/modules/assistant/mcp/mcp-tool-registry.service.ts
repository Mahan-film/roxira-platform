import * as crypto from 'crypto';
import * as path from 'path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AccessContext, AccessRequest } from '../../access/access-context';
import { AccessAction, AccessModule, permissionOf } from '../../access/catalogue';
import { TenantScope } from '../../access/services/tenant-scope';
import { roundMinorHalfUp } from '../../accounting/money';
import {
  AiDataPolicy,
  AiDataPolicyError,
  loadAiDataPolicy,
  PolicyMode,
  ProviderClass,
} from '../../ai_policy/ai-data-policy';
import {
  CountryPackExtensions2027,
  DE_PACK_EXTENSION_2027,
  MY_PACK_EXTENSION_2027,
  validateEn16931PreFlight,
} from '../../country_packs/country-pack-2027-extensions';
import { CountryPack } from '../../country_packs/country-pack.types';
import { AgentStepBudgetExceededError } from '../../durable_workflows/step-budget.policy';
import {
  canonicalJsonRfc8785,
  createSignedCopilotProposal,
  InMemoryNonceReplayStore,
  NonceReplayStore,
  ProposalLineInput,
  verifySignedCopilotProposal,
} from '../finance/copilot-proposal.adapter';
import {
  AiExecutionContext,
  InMemoryMcpIdempotencyStore,
  JSON_RPC_ERROR_CODES,
  JsonRpcId,
  JsonRpcResponse,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  McpErpReadPort,
  McpIdempotencyStore,
  McpInitializeParams,
  McpInitializeResult,
  McpMinorMoney,
  McpProblemException,
  McpProtocolVersion,
  McpResourceDefinition,
  McpResourcesListResult,
  McpSignedProposalEnvelope,
  McpToolCallParams,
  McpToolCallResult,
  McpToolDefinition,
  McpToolsListResult,
  McpValidationProblem,
  sha256Hex,
} from './mcp-protocol.types';

export const MCP_TOOL_REGISTRY_OPTIONS = 'MCP_TOOL_REGISTRY_OPTIONS';
export const MCP_ERP_READ_PORT = 'MCP_ERP_READ_PORT';

export interface McpToolRegistryOptions {
  proposalSigningSecret?: string;
  nonceStore?: NonceReplayStore;
  idempotencyStore?: McpIdempotencyStore;
  aiDataPolicy?: AiDataPolicy;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FLEX_DATE_RE = /^\d{4}[-/]\d{2}[-/]\d{2}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const INTEGER_MINOR_RE = /^-?\d+$/;
const POSITIVE_QTY_RE = /^\d+(?:\.\d{1,2})?$/;
const PROBLEM_BASE_URI = 'https://roxira.dev/problems';

const VALID_POLICY_TIERS: readonly PolicyMode[] = ['test_accounts', 'production', 'eu_tenant'];
const VALID_LEAVE_TYPES = ['ANNUAL', 'SICK', 'UNPAID', 'OTHER'] as const;

export const MCP_ERP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'accounting_get_trial_balance',
    title: 'Accounting: Trial Balance',
    description:
      'Read-only general ledger trial balance for the authenticated tenant. All monetary amounts are serialized as exact bigint minor-unit strings.',
    module: AccessModule.ACCOUNTING,
    requiredScope: 'accounting:read',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'accounting_get_account_ledger',
    title: 'Accounting: Account Ledger',
    description:
      'Read-only ledger movements and balances for a single GL account code inside the authenticated tenant.',
    module: AccessModule.ACCOUNTING,
    requiredScope: 'accounting:read',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        accountCode: { type: 'string', minLength: 1, maxLength: 32 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['accountCode'],
      additionalProperties: false,
    },
  },
  {
    name: 'accounting_get_period_status',
    title: 'Accounting: Period Lock Status',
    description:
      'Read-only accounting period lock status for the authenticated tenant as of an optional ISO date.',
    module: AccessModule.ACCOUNTING,
    requiredScope: 'accounting:read',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'invoicing_get_sales_summary',
    title: 'Invoicing: Sales Summary',
    description:
      'Read-only sales summary of issued and paid invoices by currency with exact bigint minor-unit totals.',
    module: AccessModule.INVOICING,
    requiredScope: 'invoices:read',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        toDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'inventory_get_stock_summary',
    title: 'Inventory: Stock Summary',
    description:
      'Read-only warehouse stock levels and FIFO valuations in exact bigint minor-unit strings.',
    module: AccessModule.INVENTORY,
    requiredScope: 'items:read',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        warehouseId: { type: 'integer', minimum: 1 },
        lowStockOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hr_tax_get_calendar',
    title: 'HR & Tax: Compliance Calendar',
    description:
      'Read-only statutory HR payroll and tax filing deadlines for the tenant and active CountryPack.',
    module: AccessModule.HR,
    requiredScope: 'hr:read',
    acceptedScopes: ['hr:read', 'tax:read'],
    dataClass: 'tenant-business',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        fiscalYear: { type: 'integer', minimum: 1300, maximum: 2200 },
        month: { type: 'integer', minimum: 1, maximum: 12 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'country_pack_get_capabilities',
    title: 'CountryPack: Capabilities',
    description:
      'Read-only CountryPack and CountryPackExtensions descriptor (chart of accounts, FX valuation policy, e-invoicing standard, payment rails, archive retention).',
    module: AccessModule.ACCOUNTING,
    requiredScope: 'country_packs:read',
    dataClass: 'public',
    requiresIdempotencyKey: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        packCode: { type: 'string', pattern: '^[A-Z]{2}$' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'propose_journal_entry',
    title: 'Accounting: Propose Journal Entry',
    description:
      'Validates balanced double-entry journal lines in bigint minor units and returns an RFC 8785 JCS + HMAC-SHA256 signed proposal card. Never posts directly to the ledger.',
    module: AccessModule.ACCOUNTING,
    requiredScope: 'accounting:propose',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', minLength: 1, maxLength: 512 },
        entryDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        currencyCode: { type: 'string', pattern: '^[A-Z]{3}$' },
        lines: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            properties: {
              accountCode: { type: 'string', minLength: 1, maxLength: 32 },
              debitMinor: { type: 'string', pattern: '^\\d+$' },
              creditMinor: { type: 'string', pattern: '^\\d+$' },
              costCenterCode: { type: 'string', maxLength: 32 },
              description: { type: 'string', maxLength: 255 },
            },
            required: ['accountCode'],
            additionalProperties: false,
          },
        },
      },
      required: ['description', 'lines'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_sales_invoice',
    title: 'Invoicing: Propose Sales Invoice',
    description:
      'Recomputes invoice net, VAT, and gross totals in bigint minor units and returns an RFC 8785 JCS + HMAC-SHA256 signed proposal card. Never creates or issues invoices directly.',
    module: AccessModule.INVOICING,
    requiredScope: 'invoices:propose',
    dataClass: 'tenant-business',
    requiresIdempotencyKey: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        buyerName: { type: 'string', minLength: 1, maxLength: 256 },
        buyerTaxId: { type: 'string', maxLength: 64 },
        currencyCode: { type: 'string', pattern: '^[A-Z]{3}$' },
        issueDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        paymentMeansCode: { type: 'string', maxLength: 32 },
        lines: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              description: { type: 'string', minLength: 1, maxLength: 256 },
              quantity: { type: 'string', pattern: '^\\d+(?:\\.\\d{1,2})?$' },
              unitPriceMinor: { type: 'string', pattern: '^\\d+$' },
              vatAmountMinor: { type: 'string', pattern: '^\\d+$' },
            },
            required: ['description', 'quantity', 'unitPriceMinor'],
            additionalProperties: false,
          },
        },
      },
      required: ['buyerName', 'currencyCode', 'issueDate', 'lines'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_leave_request',
    title: 'HR: Propose Leave Request',
    description:
      'Validates an employee leave request and returns an RFC 8785 JCS + HMAC-SHA256 signed proposal card for human HR approval. Never mutates HR tables directly.',
    module: AccessModule.HR,
    requiredScope: 'hr:propose',
    dataClass: 'personal',
    requiresIdempotencyKey: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      requiresHumanConfirmation: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        employeeId: { type: 'integer', minimum: 1 },
        leaveType: { type: 'string', enum: [...VALID_LEAVE_TYPES] },
        startDate: { type: 'string', pattern: '^\\d{4}[-/]\\d{2}[-/]\\d{2}$' },
        endDate: { type: 'string', pattern: '^\\d{4}[-/]\\d{2}[-/]\\d{2}$' },
        days: { type: 'number', minimum: 0.5, maximum: 366 },
        reason: { type: 'string', maxLength: 1000 },
      },
      required: ['employeeId', 'leaveType', 'startDate', 'endDate', 'days'],
      additionalProperties: false,
    },
  },
];

const ERP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: 'roxira://erp/manifest',
    name: 'AI Agent Capability Manifest',
    description: 'Standard discovery manifest for Roxira ERP MCP tools, scopes, and safety invariants.',
    mimeType: 'application/json',
    requiredScope: 'country_packs:read',
  },
  {
    uri: 'roxira://erp/country-pack/capabilities',
    name: 'Active CountryPack Capabilities',
    description: 'CountryPack and 10-point CountryPackExtensions descriptor for the authenticated tenant.',
    mimeType: 'application/json',
    requiredScope: 'country_packs:read',
  },
  {
    uri: 'roxira://erp/accounting/periods',
    name: 'Accounting Period Status',
    description: 'Active fiscal period locks and posting eligibility status.',
    mimeType: 'application/json',
    requiredScope: 'accounting:read',
  },
  {
    uri: 'roxira://erp/tax/calendar',
    name: 'HR & Tax Compliance Calendar',
    description: 'Statutory tax and payroll compliance calendar entries.',
    mimeType: 'application/json',
    requiredScope: 'hr:read',
  },
];

function makeProblem(
  status: number,
  code: string,
  title: string,
  detail: string,
  suggestedFix: string,
  field?: string,
  retryable = true,
): McpValidationProblem {
  return {
    type: `${PROBLEM_BASE_URI}/${code.toLowerCase().replace(/_/g, '-')}`,
    title,
    status,
    detail,
    code,
    ...(field ? { field } : {}),
    retryable,
    suggestedFix,
  };
}

function moneyOut(minorUnits: bigint, currencyCode: string): McpMinorMoney {
  return {
    minorUnits: minorUnits.toString(10),
    currencyCode,
  };
}

function parseExactMinorInput(raw: unknown, field: string, allowZero = true): bigint {
  if (typeof raw === 'number') {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_MINOR_UNIT_MONEY',
        'Monetary float or JSON number rejected',
        `Field "${field}" must be an exact integer minor-unit string, never a JS number or float.`,
        `Convert "${field}" to an integer minor-unit base-10 string (for example "10000") and retry.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  let parsed: bigint;
  if (typeof raw === 'bigint') {
    parsed = raw;
  } else if (typeof raw === 'string' && INTEGER_MINOR_RE.test(raw.trim())) {
    parsed = BigInt(raw.trim());
  } else {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_MINOR_UNIT_MONEY',
        'Invalid minor-unit monetary string',
        `Field "${field}" must be a base-10 integer string of minor units (no decimals or commas).`,
        `Supply "${field}" as a base-10 integer string such as "150000".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  if (parsed < 0n || (!allowZero && parsed === 0n)) {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_MINOR_UNIT_RANGE',
        'Monetary amount out of allowed range',
        `Field "${field}" must be ${allowZero ? 'non-negative' : 'strictly positive'} minor units.`,
        `Provide a ${allowZero ? 'zero or positive' : 'positive'} integer minor-unit string for "${field}".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  return parsed;
}

function parsePositiveQuantityHundredths(raw: unknown, field: string): { text: string; hundredths: bigint } {
  if (typeof raw !== 'string') {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_QUANTITY',
        'Invalid line quantity',
        `Field "${field}" must be a positive base-10 decimal string with at most 2 decimal places (JSON numbers are rejected).`,
        `Provide "${field}" as a positive string such as "1" or "2.50".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  const text = raw.trim();
  if (!text || !POSITIVE_QTY_RE.test(text)) {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_QUANTITY',
        'Invalid line quantity',
        `Field "${field}" must be a positive decimal quantity with at most 2 decimal places.`,
        `Provide "${field}" as a positive string such as "1" or "2.50".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  const [intPart, fracPart = ''] = text.split('.');
  const hundredths = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, '0'));
  if (hundredths <= 0n) {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_QUANTITY',
        'Quantity must be positive',
        `Field "${field}" must be greater than zero.`,
        `Set "${field}" to a positive value such as "1".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  return { text, hundredths };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
  pattern?: RegExp,
  patternHint?: string,
): string {
  const val = obj[field];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new McpProblemException(
      makeProblem(
        400,
        'MISSING_REQUIRED_FIELD',
        'Missing or empty string field',
        `Field "${field}" is required and must be a non-empty string.`,
        `Provide a non-empty string for "${field}".`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new McpProblemException(
      makeProblem(
        400,
        'FIELD_TOO_LONG',
        'Field exceeds maximum length',
        `Field "${field}" exceeds maximum length of ${maxLength}.`,
        `Shorten "${field}" to at most ${maxLength} characters.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_FIELD_FORMAT',
        'Field format mismatch',
        `Field "${field}" has invalid format.${patternHint ? ` ${patternHint}` : ''}`,
        patternHint ?? `Fix the format of "${field}" to match the tool JSON Schema.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  return trimmed;
}

function optionalBoundedString(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
  pattern?: RegExp,
  patternHint?: string,
): string | undefined {
  const val = obj[field];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'string') {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_FIELD_TYPE',
        'Expected string value',
        `Field "${field}" must be a string.`,
        `Pass "${field}" as a string.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new McpProblemException(
      makeProblem(
        400,
        'FIELD_TOO_LONG',
        'Field exceeds maximum length',
        `Field "${field}" exceeds maximum length of ${maxLength}.`,
        `Shorten "${field}" to at most ${maxLength} characters.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new McpProblemException(
      makeProblem(
        400,
        'INVALID_FIELD_FORMAT',
        'Field format mismatch',
        `Field "${field}" has invalid format.${patternHint ? ` ${patternHint}` : ''}`,
        patternHint ?? `Fix the format of "${field}" to match the tool JSON Schema.`,
        field,
        true,
      ),
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    );
  }
  return trimmed;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], contextLabel: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new McpProblemException(
        makeProblem(
          400,
          'UNEXPECTED_ARGUMENT',
          'Unexpected argument field',
          `Unknown field "${key}" in ${contextLabel}.`,
          `Remove "${key}" from ${contextLabel}; allowed fields are: ${allowed.join(', ')}.`,
          key,
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
  }
}

function signCanonicalPayload(payload: unknown, secret: string): string {
  if (!secret || secret.trim().length === 0) {
    throw new McpProblemException(
      makeProblem(
        403,
        'MISSING_SIGNING_SECRET',
        'Proposal signing key unavailable',
        'Signing secret not configured; set proposalSigningSecret or COPILOT_PROPOSAL_SECRET.',
        'Configure proposalSigningSecret or COPILOT_PROPOSAL_SECRET before calling proposal tools.',
        undefined,
        false,
      ),
      JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
    );
  }
  return crypto
    .createHmac('sha256', secret)
    .update(canonicalJsonRfc8785(payload), 'utf8')
    .digest('hex');
}

@Injectable()
export class McpToolRegistryService {
  private readonly nonceStore: NonceReplayStore;
  private readonly idempotencyStore: McpIdempotencyStore;
  private readonly aiDataPolicy: AiDataPolicy;
  private readonly explicitSecret?: string;

  constructor(
    private readonly tenantScope: TenantScope,
    @Optional() @Inject(MCP_ERP_READ_PORT) private readonly readPort?: McpErpReadPort,
    @Optional() @Inject(MCP_TOOL_REGISTRY_OPTIONS) options?: McpToolRegistryOptions,
  ) {
    this.nonceStore = options?.nonceStore ?? new InMemoryNonceReplayStore();
    this.idempotencyStore = options?.idempotencyStore ?? new InMemoryMcpIdempotencyStore();
    this.explicitSecret = options?.proposalSigningSecret;
    this.aiDataPolicy =
      options?.aiDataPolicy ??
      loadAiDataPolicy([
        path.resolve(process.cwd(), 'config/models.yaml'),
        path.resolve(process.cwd(), '../../config/models.yaml'),
      ]);
  }

  private assertTenantScope(): TenantScope {
    if (!this.tenantScope || typeof this.tenantScope.run !== 'function') {
      throw new McpProblemException(
        makeProblem(
          403,
          'TENANT_SCOPE_UNAVAILABLE',
          'TenantScope unavailable',
          'MCP tools cannot execute outside a verified TenantScope boundary.',
          'Wire TenantScope into McpToolRegistryService.',
          undefined,
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    return this.tenantScope;
  }

  private requireSigningSecret(): string {
    const secret = (this.explicitSecret ?? process.env.COPILOT_PROPOSAL_SECRET ?? '').trim();
    if (!secret) {
      throw new McpProblemException(
        makeProblem(
          403,
          'MISSING_SIGNING_SECRET',
          'Proposal signing key unavailable',
          'Signing secret not configured; set proposalSigningSecret or COPILOT_PROPOSAL_SECRET.',
          'Configure proposalSigningSecret or COPILOT_PROPOSAL_SECRET before calling proposal tools.',
          undefined,
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    return secret;
  }

  /**
   * Transport-agnostic JSON-RPC 2.0 entrypoint for Streamable HTTP, internal Bifrost `mcp_library.json`,
   * or stdio transports. Fails closed on missing/invalid `AiExecutionContext`.
   */
  async handleJsonRpc(request: unknown, ctx: AiExecutionContext): Promise<JsonRpcResponse> {
    const id: JsonRpcId =
      isPlainObject(request) && (typeof request.id === 'string' || typeof request.id === 'number' || request.id === null)
        ? request.id
        : null;

    if (!isPlainObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return this.errorResponse(
        id,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid JSON-RPC 2.0 request.',
        makeProblem(
          400,
          'INVALID_JSON_RPC',
          'Invalid JSON-RPC 2.0 envelope',
          'Request must be an object with jsonrpc="2.0" and string method.',
          'Send {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}.',
          'jsonrpc',
          true,
        ),
      );
    }

    try {
      this.assertExecutionContext(ctx);

      switch (request.method) {
        case 'initialize': {
          const result = this.initialize(request.params as McpInitializeParams | undefined, ctx);
          return { jsonrpc: '2.0', id, result };
        }
        case 'tools/list': {
          const result = this.listToolsResult(ctx);
          return { jsonrpc: '2.0', id, result };
        }
        case 'resources/list': {
          const result = this.listResourcesResult(ctx);
          return { jsonrpc: '2.0', id, result };
        }
        case 'tools/call': {
          const params = request.params;
          if (!isPlainObject(params) || typeof params.name !== 'string' || params.name.trim().length === 0) {
            throw new McpProblemException(
              makeProblem(
                400,
                'MISSING_TOOL_NAME',
                'Missing tool name',
                'tools/call requires params.name.',
                'Provide params.name matching one of the tools returned by tools/list.',
                'params.name',
                true,
              ),
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            );
          }
          if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
            throw new McpProblemException(
              makeProblem(
                400,
                'INVALID_TOOL_ARGUMENTS',
                'Tool arguments must be an object',
                'params.arguments must be a plain JSON object when provided.',
                'Wrap tool arguments inside a JSON object {}.',
                'params.arguments',
                true,
              ),
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            );
          }
          const callParams: McpToolCallParams = {
            name: params.name.trim(),
            arguments: params.arguments ?? {},
          };
          const result = await this.callTool(callParams, ctx);
          return { jsonrpc: '2.0', id, result };
        }
        default:
          return this.errorResponse(
            id,
            JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
            `Method not found: ${request.method}`,
            makeProblem(
              404,
              'METHOD_NOT_FOUND',
              'Unsupported MCP JSON-RPC method',
              `Unsupported method "${request.method}".`,
              'Use one of: initialize, tools/list, tools/call, resources/list.',
              'method',
              true,
            ),
          );
      }
    } catch (err) {
      if (err instanceof McpProblemException) {
        return this.errorResponse(id, err.jsonRpcCode, err.problem.detail, err.problem);
      }
      if (err instanceof AgentStepBudgetExceededError) {
        return this.errorResponse(
          id,
          JSON_RPC_ERROR_CODES.BUDGET_EXHAUSTED,
          err.message,
          makeProblem(
            429,
            err.code,
            'Agent step budget exhausted',
            err.message,
            'Stop further autonomous tool calls and return control to the orchestrator or human operator.',
            'stepBudget',
            false,
          ),
        );
      }
      if (err instanceof AiDataPolicyError) {
        return this.errorResponse(
          id,
          JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
          err.message,
          makeProblem(
            403,
            'AI_DATA_POLICY_VIOLATION',
            'AI data policy forbids this provider class',
            err.message,
            'Route the request through an allowed no-log or EU-resident provider matching policyTier.',
            'policyTier',
            false,
          ),
        );
      }
      const message = err instanceof Error ? err.message : 'Internal MCP registry error';
      return this.errorResponse(
        id,
        JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        message,
        makeProblem(
          500,
          'MCP_INTERNAL_ERROR',
          'Internal tool execution error',
          message,
          'Inspect server diagnostics before retrying.',
          undefined,
          false,
        ),
      );
    }
  }

  private errorResponse(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: McpValidationProblem | Record<string, unknown>,
  ): JsonRpcResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        data: data ?? {},
      },
    };
  }

  /** Zero-Trust OWASP LLM06 invariant: fail closed on missing/empty tenant, actor, scope list, policyTier, or budget. */
  assertExecutionContext(ctx: AiExecutionContext): void {
    if (!ctx || typeof ctx !== 'object') {
      throw new McpProblemException(
        makeProblem(
          403,
          'MISSING_EXECUTION_CONTEXT',
          'Missing AI execution context',
          'Authenticated AiExecutionContext is required.',
          'Supply a verified AiExecutionContext bound to the caller token.',
          'context',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (!ctx.tenantId || typeof ctx.tenantId !== 'string' || !UUID_RE.test(ctx.tenantId.trim())) {
      throw new McpProblemException(
        makeProblem(
          403,
          'INVALID_TENANT_CONTEXT',
          'Missing or invalid tenantId',
          'AiExecutionContext.tenantId must be a valid non-empty UUID.',
          'Authenticate with a tenant-bound API token (rxk_<tenantUuid>_...) or verified JWT.',
          'tenantId',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (!ctx.actorUserId || typeof ctx.actorUserId !== 'string' || ctx.actorUserId.trim().length === 0) {
      throw new McpProblemException(
        makeProblem(
          403,
          'MISSING_ACTOR_IDENTITY',
          'Missing actorUserId',
          'AiExecutionContext.actorUserId is required.',
          'Set actorUserId from the authenticated AI principal.',
          'actorUserId',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (ctx.actorType !== 'ai') {
      throw new McpProblemException(
        makeProblem(
          403,
          'INVALID_ACTOR_TYPE',
          'Invalid actorType for AI MCP endpoint',
          'AiExecutionContext.actorType must strictly equal "ai".',
          'Include X-Roxira-Actor-Type: ai on AI agent calls.',
          'actorType',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (!Array.isArray(ctx.scopes)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'MISSING_SCOPES',
          'Missing scopes array',
          'AiExecutionContext.scopes must be an explicit array of granted scopes.',
          'Provide granted scopes on the authenticated token.',
          'scopes',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (!VALID_POLICY_TIERS.includes(ctx.policyTier)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'INVALID_POLICY_TIER',
          'Invalid AI data policy tier',
          `AiExecutionContext.policyTier must be one of ${VALID_POLICY_TIERS.join(', ')}.`,
          'Resolve policyTier via AiDataPolicy before invoking MCP tools.',
          'policyTier',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (!ctx.stepBudget || typeof ctx.stepBudget.assertBeforeStep !== 'function') {
      throw new McpProblemException(
        makeProblem(
          403,
          'MISSING_STEP_BUDGET',
          'Missing AgentStepBudgetTracker',
          'AiExecutionContext.stepBudget must be an AgentStepBudgetTracker instance.',
          'Bind an AgentStepBudgetTracker for the tenant before calling MCP tools.',
          'stepBudget',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (ctx.stepBudget.tenantId !== ctx.tenantId) {
      throw new McpProblemException(
        makeProblem(
          403,
          'STEP_BUDGET_TENANT_MISMATCH',
          'Step budget tenant mismatch',
          'AgentStepBudgetTracker.tenantId does not match AiExecutionContext.tenantId.',
          'Construct AgentStepBudgetTracker using the exact authenticated tenantId.',
          'stepBudget',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    if (ctx.access && (ctx.access.tenantId !== ctx.tenantId || ctx.access.userId !== ctx.actorUserId)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'ACCESS_CONTEXT_MISMATCH',
          'AccessContext identity mismatch',
          'AiExecutionContext.access does not match tenantId/actorUserId.',
          'Use the verified AccessContext belonging to the authenticated AI principal.',
          'access',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
  }

  initialize(params: McpInitializeParams | undefined, ctx: AiExecutionContext): McpInitializeResult {
    this.assertExecutionContext(ctx);
    const requested = params?.protocolVersion;
    const protocolVersion: McpProtocolVersion =
      requested && (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? (requested as McpProtocolVersion)
        : '2025-06-18';

    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: {
        name: 'roxira-erp-mcp-fabric',
        version: '1.0.0',
      },
      instructions:
        'All monetary quantities are exact base-10 integer minor-unit strings. Write tools return signed JCS+HMAC proposals only and never mutate ERP tables directly.',
    };
  }

  listTools(ctx: AiExecutionContext): McpToolDefinition[] {
    this.assertExecutionContext(ctx);
    return MCP_ERP_TOOLS.filter((tool) => this.hasToolScope(ctx.scopes, tool));
  }

  listToolsResult(ctx: AiExecutionContext): McpToolsListResult {
    return { tools: this.listTools(ctx) };
  }

  listResources(ctx: AiExecutionContext): McpResourceDefinition[] {
    this.assertExecutionContext(ctx);
    return ERP_RESOURCES.filter((res) => ctx.scopes.includes(res.requiredScope));
  }

  listResourcesResult(ctx: AiExecutionContext): McpResourcesListResult {
    return { resources: this.listResources(ctx) };
  }

  private hasToolScope(scopes: readonly string[], tool: McpToolDefinition): boolean {
    const accepted = tool.acceptedScopes ?? [tool.requiredScope];
    return accepted.some((s) => scopes.includes(s));
  }

  private assertToolPolicy(tool: McpToolDefinition, ctx: AiExecutionContext): void {
    if (!this.hasToolScope(ctx.scopes, tool)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'INSUFFICIENT_SCOPE',
          'Insufficient token scope for MCP tool',
          `Tool "${tool.name}" requires scope "${tool.requiredScope}".`,
          `Request or issue an API token granting "${tool.requiredScope}".`,
          'scopes',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }

    if (ctx.entitledModules && !ctx.entitledModules.includes(tool.module)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'MODULE_NOT_ENTITLED',
          'Tenant module not enabled',
          `Module "${tool.module}" is not enabled for tenant ${ctx.tenantId}.`,
          `Enable "${tool.module}" in tenant entitlements before invoking "${tool.name}".`,
          'entitledModules',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }

    const effectivePolicy = this.effectivePolicyForContext(ctx);
    const providerClass: ProviderClass =
      ctx.providerClass ??
      (ctx.policyTier === 'eu_tenant'
        ? 'eu_no_log'
        : ctx.policyTier === 'production'
          ? 'no_log'
          : 'may_log');

    if (!effectivePolicy.allows(tool.dataClass, providerClass)) {
      throw new AiDataPolicyError(tool.dataClass, ctx.policyTier, providerClass, effectivePolicy.mode);
    }
  }

  private effectivePolicyForContext(ctx: AiExecutionContext): AiDataPolicy {
    if (ctx.policyTier === 'eu_tenant') {
      return this.aiDataPolicy.forTenant({ isEuTenant: true });
    }
    if (ctx.policyTier === 'production' && this.aiDataPolicy.mode === 'test_accounts') {
      return new AiDataPolicy(
        'production',
        {
          public: ['may_log', 'no_log', 'eu_no_log'],
          'tenant-business': ['no_log', 'eu_no_log'],
          personal: ['no_log', 'eu_no_log'],
        },
        new Map(),
        this.aiDataPolicy.euProfile,
      );
    }
    return this.aiDataPolicy;
  }

  async callTool(params: McpToolCallParams, ctx: AiExecutionContext): Promise<McpToolCallResult> {
    this.assertExecutionContext(ctx);
    this.assertTenantScope();
    const tool = MCP_ERP_TOOLS.find((t) => t.name === params.name);
    if (!tool) {
      throw new McpProblemException(
        makeProblem(
          404,
          'UNKNOWN_TOOL',
          'Unknown MCP tool',
          `Tool "${params.name}" is not registered in Roxira ERP MCP Fabric.`,
          `Call tools/list and choose one of the registered tool names.`,
          'name',
          true,
        ),
        JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      );
    }

    this.assertToolPolicy(tool, ctx);

    const args = params.arguments ?? {};
    ctx.stepBudget.assertBeforeStep({
      externalCall: Boolean(tool.isExternalCall),
      estimatedTokens: tool.estimatedTokens ?? 0,
    });

    const structuredContent = await this.dispatchTool(tool, args, ctx);

    ctx.stepBudget.recordCompletion({
      externalCall: Boolean(tool.isExternalCall),
      tokensUsed: tool.estimatedTokens ?? 0,
    });

    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
  }

  private async dispatchTool(
    tool: McpToolDefinition,
    args: Record<string, unknown>,
    ctx: AiExecutionContext,
  ): Promise<unknown> {
    switch (tool.name) {
      case 'accounting_get_trial_balance':
        rejectUnknownKeys(args, [], tool.name);
        return this.runTenantScopedRead(ctx, (port) => this.readTrialBalance(ctx.tenantId, port));

      case 'accounting_get_account_ledger': {
        rejectUnknownKeys(args, ['accountCode', 'limit'], tool.name);
        const accountCode = requireNonEmptyString(args, 'accountCode', 32);
        const limit = this.parseOptionalPositiveInt(args.limit, 'limit', 1, 100, 50);
        return this.runTenantScopedRead(ctx, (port) =>
          this.readAccountLedger(ctx.tenantId, accountCode, limit, port),
        );
      }

      case 'accounting_get_period_status': {
        rejectUnknownKeys(args, ['asOfDate'], tool.name);
        const asOfDate = optionalBoundedString(
          args,
          'asOfDate',
          10,
          ISO_DATE_RE,
          'Provide asOfDate as ISO YYYY-MM-DD.',
        );
        return this.runTenantScopedRead(ctx, (port) =>
          port.getPeriodStatus(ctx.tenantId, asOfDate),
        );
      }

      case 'invoicing_get_sales_summary': {
        rejectUnknownKeys(args, ['fromDate', 'toDate'], tool.name);
        const fromDate = optionalBoundedString(
          args,
          'fromDate',
          10,
          ISO_DATE_RE,
          'Provide fromDate as ISO YYYY-MM-DD.',
        );
        const toDate = optionalBoundedString(
          args,
          'toDate',
          10,
          ISO_DATE_RE,
          'Provide toDate as ISO YYYY-MM-DD.',
        );
        if (fromDate && toDate && fromDate > toDate) {
          throw new McpProblemException(
            makeProblem(
              400,
              'INVALID_DATE_RANGE',
              'Invalid date range',
              `fromDate (${fromDate}) cannot be after toDate (${toDate}).`,
              'Ensure fromDate <= toDate in YYYY-MM-DD format.',
              'fromDate',
              true,
            ),
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          );
        }
        return this.runTenantScopedRead(ctx, (port) =>
          this.readSalesSummary(ctx.tenantId, { fromDate, toDate }, port),
        );
      }

      case 'inventory_get_stock_summary': {
        rejectUnknownKeys(args, ['warehouseId', 'lowStockOnly', 'limit'], tool.name);
        const warehouseId =
          args.warehouseId === undefined
            ? undefined
            : this.parseOptionalPositiveInt(args.warehouseId, 'warehouseId', 1, 1_000_000_000, 1);
        if (args.lowStockOnly !== undefined && typeof args.lowStockOnly !== 'boolean') {
          throw new McpProblemException(
            makeProblem(
              400,
              'INVALID_FIELD_TYPE',
              'Expected boolean value',
              'Field "lowStockOnly" must be a boolean.',
              'Pass true or false for "lowStockOnly".',
              'lowStockOnly',
              true,
            ),
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          );
        }
        const limit = this.parseOptionalPositiveInt(args.limit, 'limit', 1, 100, 20);
        return this.runTenantScopedRead(ctx, (port) =>
          this.readStockSummary(
            ctx.tenantId,
            { warehouseId, lowStockOnly: args.lowStockOnly as boolean | undefined, limit },
            port,
          ),
        );
      }

      case 'hr_tax_get_calendar': {
        rejectUnknownKeys(args, ['fiscalYear', 'month'], tool.name);
        const fiscalYear =
          args.fiscalYear === undefined
            ? undefined
            : this.parseOptionalPositiveInt(args.fiscalYear, 'fiscalYear', 1300, 2200, 2026);
        const month =
          args.month === undefined
            ? undefined
            : this.parseOptionalPositiveInt(args.month, 'month', 1, 12, 1);
        return this.runTenantScopedRead(ctx, (port) =>
          port.getTaxAndHrCalendar(ctx.tenantId, {
            fiscalYear,
            month,
            countryCode: ctx.countryPack?.country,
          }),
        );
      }

      case 'country_pack_get_capabilities': {
        rejectUnknownKeys(args, ['packCode'], tool.name);
        const packCode = optionalBoundedString(
          args,
          'packCode',
          2,
          /^[A-Z]{2}$/,
          'Provide packCode as a 2-letter uppercase ISO 3166-1 alpha-2 code (e.g. "DE", "MY").',
        );
        return this.readCountryPackCapabilities(ctx, packCode);
      }

      case 'propose_journal_entry':
        return this.proposeJournalEntry(args, ctx);

      case 'propose_sales_invoice':
        return this.proposeSalesInvoice(args, ctx);

      case 'propose_leave_request':
        return this.proposeLeaveRequest(args, ctx);

      default:
        throw new McpProblemException(
          makeProblem(
            404,
            'UNKNOWN_TOOL',
            'Unknown tool',
            `Tool "${tool.name}" is not implemented.`,
            'Choose a tool from tools/list.',
            'name',
            false,
          ),
          JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        );
    }
  }

  private parseOptionalPositiveInt(
    raw: unknown,
    field: string,
    min: number,
    max: number,
    fallback: number,
  ): number {
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
      throw new McpProblemException(
        makeProblem(
          400,
          'INVALID_INTEGER_RANGE',
          'Integer parameter out of range',
          `Field "${field}" must be an integer between ${min} and ${max}.`,
          `Set "${field}" to an integer in [${min}, ${max}].`,
          field,
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    return raw;
  }

  /** Enforces TenantScope boundary on every DB-backed read tool (fail closed if TenantScope or port is absent). */
  private async runTenantScopedRead<T>(
    ctx: AiExecutionContext,
    fn: (port: McpErpReadPort) => Promise<T>,
  ): Promise<T> {
    const tenantScope = this.assertTenantScope();
    if (!this.readPort) {
      throw new McpProblemException(
        makeProblem(
          403,
          'TENANT_SCOPE_UNAVAILABLE',
          'TenantScope or ERP read port unavailable',
          'Read tools cannot execute outside a verified TenantScope boundary.',
          'Wire TenantScope and McpErpReadPort into McpToolRegistryService.',
          undefined,
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }
    const readPort = this.readPort;
    return tenantScope.run(ctx.tenantId, async () => fn(readPort));
  }

  private async readTrialBalance(tenantId: string, port: McpErpReadPort) {
    const tb = await port.getTrialBalance(tenantId);
    return {
      tenantId,
      currencyCode: tb.currencyCode,
      balanced: tb.balanced,
      totalDebit: moneyOut(tb.totalDebitMinor, tb.currencyCode),
      totalCredit: moneyOut(tb.totalCreditMinor, tb.currencyCode),
      rows: tb.rows.map((r) => ({
        accountCode: r.accountCode,
        accountName: r.accountName,
        accountType: r.accountType,
        debit: moneyOut(r.debitMinor, r.currencyCode),
        credit: moneyOut(r.creditMinor, r.currencyCode),
        balance: moneyOut(r.balanceMinor, r.currencyCode),
      })),
    };
  }

  private async readAccountLedger(
    tenantId: string,
    accountCode: string,
    limit: number,
    port: McpErpReadPort,
  ) {
    const ledger = await port.getAccountLedger(tenantId, accountCode, limit);
    return {
      tenantId,
      accountCode: ledger.accountCode,
      accountName: ledger.accountName,
      currencyCode: ledger.currencyCode,
      openingBalance: moneyOut(ledger.openingBalanceMinor, ledger.currencyCode),
      closingBalance: moneyOut(ledger.closingBalanceMinor, ledger.currencyCode),
      entries: ledger.entries.map((e) => ({
        entryNumber: e.entryNumber,
        dateIso: e.dateIso,
        description: e.description,
        debit: moneyOut(e.debitMinor, ledger.currencyCode),
        credit: moneyOut(e.creditMinor, ledger.currencyCode),
        runningBalance: moneyOut(e.runningBalanceMinor, ledger.currencyCode),
      })),
    };
  }

  private async readSalesSummary(
    tenantId: string,
    filter: { fromDate?: string; toDate?: string },
    port: McpErpReadPort,
  ) {
    const summary = await port.getSalesSummary(tenantId, filter);
    return {
      tenantId,
      fromDate: summary.fromDate,
      toDate: summary.toDate,
      byCurrency: summary.byCurrency.map((row) => ({
        currencyCode: row.currencyCode,
        invoiceCount: row.invoiceCount,
        total: moneyOut(row.totalMinor, row.currencyCode),
        vat: moneyOut(row.vatMinor, row.currencyCode),
      })),
    };
  }

  private async readStockSummary(
    tenantId: string,
    filter: { warehouseId?: number; lowStockOnly?: boolean; limit: number },
    port: McpErpReadPort,
  ) {
    const stock = await port.getStockSummary(tenantId, filter);
    return {
      tenantId,
      totalItems: stock.totalItems,
      lowStockCount: stock.lowStockCount,
      items: stock.items.map((item) => ({
        sku: item.sku,
        name: item.name,
        warehouseId: item.warehouseId ?? null,
        quantity: item.quantity,
        minQuantity: item.minQuantity,
        lowStock: item.lowStock,
        fifoValuation: moneyOut(item.fifoValuationMinor, item.currencyCode),
      })),
    };
  }

  private readCountryPackCapabilities(ctx: AiExecutionContext, requestedCode?: string) {
    const pack: CountryPack | undefined = ctx.countryPack;
    const ext2027: CountryPackExtensions2027 | undefined =
      requestedCode === 'DE'
        ? DE_PACK_EXTENSION_2027
        : requestedCode === 'MY'
          ? MY_PACK_EXTENSION_2027
          : ctx.countryPackExtensions2027 ??
            (pack?.country === 'DE'
              ? DE_PACK_EXTENSION_2027
              : pack?.country === 'MY'
                ? MY_PACK_EXTENSION_2027
                : undefined);

    const activeCode = requestedCode ?? pack?.country ?? ext2027?.packCode ?? 'DEFAULT';
    return {
      tenantId: ctx.tenantId,
      countryCode: activeCode,
      locale: pack
        ? {
            languages: pack.locale.languages,
            direction: pack.locale.direction,
            currencyCode: pack.locale.currency.code,
            minorUnits: pack.locale.currency.minorUnits,
            timeZone: pack.locale.timeZone,
            primaryCalendar: pack.calendars.primary,
          }
        : null,
      extensions: ctx.countryPackExtensions ?? pack?.extensions ?? null,
      extensions2027: ext2027 ?? null,
      paymentRails: pack?.paymentRails?.map((r) => ({ id: r.id, name: r.name, methods: r.methods })) ?? [],
    };
  }

  private buildAccessRequest(ctx: AiExecutionContext, module: AccessModule): AccessRequest {
    if (ctx.access) {
      return {
        user: { id: ctx.actorUserId, tenantId: ctx.tenantId },
        access: ctx.access,
      } as unknown as AccessRequest;
    }
    const readPerm = permissionOf(module, AccessAction.READ);
    const access: AccessContext = {
      userId: ctx.actorUserId,
      tenantId: ctx.tenantId,
      membershipId: `ai:${ctx.actorUserId}`,
      roleKey: 'ai_assistant',
      permissions: new Set<string>([readPerm]),
      entitledModules: new Set<string>(ctx.entitledModules ?? [module]),
      branchId: null,
      branchScoped: false,
      require2fa: false,
      isAiIdentity: true,
    };
    return {
      user: { id: ctx.actorUserId, tenantId: ctx.tenantId },
      access,
    } as unknown as AccessRequest;
  }

  private requireIdempotencyKey(ctx: AiExecutionContext): string {
    const key = ctx.idempotencyKey?.trim();
    if (!key) {
      throw new McpProblemException(
        makeProblem(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency key is required for write proposals',
          'All proposal tools require a non-empty idempotencyKey.',
          'Supply X-Idempotency-Key or AiExecutionContext.idempotencyKey and retry.',
          'idempotencyKey',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    return key;
  }

  private async signWithIdempotency<TPayload>(
    ctx: AiExecutionContext,
    module: AccessModule,
    tool: string,
    domainPayload: TPayload,
    proposalLines: ProposalLineInput[],
    warnings: string[] = [],
  ): Promise<McpSignedProposalEnvelope<TPayload>> {
    const idempotencyKey = this.requireIdempotencyKey(ctx);
    const idempotencyFingerprint = sha256Hex(canonicalJsonRfc8785(domainPayload));

    const existing = await this.idempotencyStore.get(ctx.tenantId, tool, idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== idempotencyFingerprint) {
        throw new McpProblemException(
          makeProblem(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency key reused with a different payload',
            `Idempotency key "${idempotencyKey}" was already used with a different ${tool} payload.`,
            'Generate a fresh idempotencyKey for the modified payload, or resend the identical payload.',
            'idempotencyKey',
            false,
          ),
          JSON_RPC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        );
      }
      return existing.envelope as McpSignedProposalEnvelope<TPayload>;
    }

    const secret = this.requireSigningSecret();

    const accessReq = this.buildAccessRequest(ctx, module);
    const proposal = createSignedCopilotProposal(
      accessReq,
      {
        module,
        tool,
        lines: proposalLines,
        nowMs: ctx.nowMs,
      },
      secret,
    );

    const payloadSignature = signCanonicalPayload(
      {
        proposal,
        domainPayload,
        idempotencyKey,
        idempotencyFingerprint,
      },
      secret,
    );

    const envelope: McpSignedProposalEnvelope<TPayload> = {
      proposal,
      domainPayload,
      idempotencyKey,
      idempotencyFingerprint,
      payloadSignature,
      requiresHumanConfirmation: true,
      executionMode: 'human_rbac_or_durable_workflow',
      warnings,
    };

    await this.idempotencyStore.put(ctx.tenantId, tool, idempotencyKey, {
      fingerprint: idempotencyFingerprint,
      envelope,
    });
    return envelope;
  }

  private async proposeJournalEntry(args: Record<string, unknown>, ctx: AiExecutionContext) {
    rejectUnknownKeys(args, ['description', 'entryDate', 'currencyCode', 'lines'], 'propose_journal_entry');
    const description = requireNonEmptyString(args, 'description', 512);
    const entryDate = optionalBoundedString(args, 'entryDate', 10, ISO_DATE_RE, 'Use ISO YYYY-MM-DD.');
    const currencyCode =
      optionalBoundedString(args, 'currencyCode', 3, ISO_CURRENCY_RE, 'Use 3-letter uppercase ISO currency.') ??
      ctx.countryPack?.locale.currency.code ??
      'IRR';

    if (!Array.isArray(args.lines) || args.lines.length < 2) {
      throw new McpProblemException(
        makeProblem(
          400,
          'INVALID_JOURNAL_LINES',
          'At least two journal lines required',
          'Double-entry journal proposals require at least 2 lines.',
          'Provide at least one debit line and one credit line inside "lines".',
          'lines',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }

    let debitSum = 0n;
    let creditSum = 0n;
    const warnings: string[] = [];
    const normalizedLines: Array<{
      accountCode: string;
      debitMinor: string;
      creditMinor: string;
      costCenterCode: string | null;
      description: string | null;
    }> = [];
    const proposalLines: ProposalLineInput[] = [];

    for (let i = 0; i < args.lines.length; i++) {
      const rawLine = args.lines[i];
      if (!isPlainObject(rawLine)) {
        throw new McpProblemException(
          makeProblem(
            400,
            'INVALID_JOURNAL_LINE',
            'Journal line must be an object',
            `lines[${i}] must be a JSON object.`,
            `Provide {accountCode, debitMinor|creditMinor} for lines[${i}].`,
            `lines[${i}]`,
            true,
          ),
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        );
      }
      rejectUnknownKeys(
        rawLine,
        ['accountCode', 'debitMinor', 'creditMinor', 'costCenterCode', 'description'],
        `lines[${i}]`,
      );
      const accountCode = requireNonEmptyString(rawLine, 'accountCode', 32);
      const debitMinor =
        rawLine.debitMinor !== undefined ? parseExactMinorInput(rawLine.debitMinor, `lines[${i}].debitMinor`, true) : 0n;
      const creditMinor =
        rawLine.creditMinor !== undefined
          ? parseExactMinorInput(rawLine.creditMinor, `lines[${i}].creditMinor`, true)
          : 0n;

      if ((debitMinor > 0n && creditMinor > 0n) || (debitMinor === 0n && creditMinor === 0n)) {
        throw new McpProblemException(
          makeProblem(
            422,
            'INVALID_JOURNAL_LINE_SIDES',
            'Line must be strictly one-sided',
            `lines[${i}] (${accountCode}) must have either debitMinor > 0 OR creditMinor > 0, never both or zero.`,
            `Set exactly one of debitMinor or creditMinor to a positive minor-unit string on lines[${i}].`,
            `lines[${i}]`,
            true,
          ),
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        );
      }
      const costCenterCode = optionalBoundedString(rawLine, 'costCenterCode', 32) ?? null;
      const lineDesc = optionalBoundedString(rawLine, 'description', 255) ?? null;
      if (!lineDesc) {
        warnings.push(`Line ${i} (${accountCode}) has no description.`);
      }

      debitSum += debitMinor;
      creditSum += creditMinor;
      normalizedLines.push({
        accountCode,
        debitMinor: debitMinor.toString(10),
        creditMinor: creditMinor.toString(10),
        costCenterCode,
        description: lineDesc,
      });
      proposalLines.push({
        description: `${accountCode}:${debitMinor > 0n ? 'DR' : 'CR'}`,
        baseAmount: debitMinor > 0n ? debitMinor : creditMinor,
        vatAmount: 0n,
      });
    }

    if (debitSum !== creditSum) {
      throw new McpProblemException(
        makeProblem(
          422,
          'JOURNAL_UNBALANCED',
          'Journal entry is unbalanced',
          `Sum of debitMinor (${debitSum.toString(10)}) does not equal sum of creditMinor (${creditSum.toString(10)}).`,
          'Adjust line amounts so total debitMinor equals total creditMinor in integer minor units.',
          'lines',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }

    const domainPayload = {
      kind: 'accounting.journal_entry.proposal' as const,
      description,
      entryDate: entryDate ?? null,
      currencyCode,
      totalDebitMinor: debitSum.toString(10),
      totalCreditMinor: creditSum.toString(10),
      lines: normalizedLines,
    };

    return this.signWithIdempotency(
      ctx,
      AccessModule.ACCOUNTING,
      'propose_journal_entry',
      domainPayload,
      proposalLines,
      warnings,
    );
  }

  private async proposeSalesInvoice(args: Record<string, unknown>, ctx: AiExecutionContext) {
    rejectUnknownKeys(
      args,
      ['buyerName', 'buyerTaxId', 'currencyCode', 'issueDate', 'paymentMeansCode', 'lines'],
      'propose_sales_invoice',
    );
    const buyerName = requireNonEmptyString(args, 'buyerName', 256);
    const buyerTaxId = optionalBoundedString(args, 'buyerTaxId', 64) ?? null;
    const currencyCode = requireNonEmptyString(
      args,
      'currencyCode',
      3,
      ISO_CURRENCY_RE,
      'Provide a 3-letter uppercase ISO 4217 currency code.',
    );
    const issueDate = requireNonEmptyString(args, 'issueDate', 10, ISO_DATE_RE, 'Use ISO YYYY-MM-DD.');
    const paymentMeansCode = optionalBoundedString(args, 'paymentMeansCode', 32) ?? null;

    if (!Array.isArray(args.lines) || args.lines.length < 1) {
      throw new McpProblemException(
        makeProblem(
          400,
          'MISSING_INVOICE_LINES',
          'At least one invoice line is required',
          'Invoice proposals require at least 1 line item.',
          'Add at least one object to "lines" with description, quantity, and unitPriceMinor.',
          'lines',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }

    let netTotalMinor = 0n;
    let vatTotalMinor = 0n;
    const normalizedLines: Array<{
      description: string;
      quantity: string;
      unitPriceMinor: string;
      netMinor: string;
      vatMinor: string;
      grossMinor: string;
    }> = [];
    const proposalLines: ProposalLineInput[] = [];

    for (let i = 0; i < args.lines.length; i++) {
      const rawLine = args.lines[i];
      if (!isPlainObject(rawLine)) {
        throw new McpProblemException(
          makeProblem(
            400,
            'INVALID_INVOICE_LINE',
            'Invoice line must be an object',
            `lines[${i}] must be a JSON object.`,
            `Provide {description, quantity, unitPriceMinor} for lines[${i}].`,
            `lines[${i}]`,
            true,
          ),
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        );
      }
      rejectUnknownKeys(
        rawLine,
        ['description', 'quantity', 'unitPriceMinor', 'vatAmountMinor'],
        `lines[${i}]`,
      );
      const lineDescription = requireNonEmptyString(rawLine, 'description', 256);
      const qty = parsePositiveQuantityHundredths(rawLine.quantity, `lines[${i}].quantity`);
      const unitPriceMinor = parseExactMinorInput(
        rawLine.unitPriceMinor,
        `lines[${i}].unitPriceMinor`,
        false,
      );
      const vatMinor =
        rawLine.vatAmountMinor !== undefined
          ? parseExactMinorInput(rawLine.vatAmountMinor, `lines[${i}].vatAmountMinor`, true)
          : 0n;

      const lineNetMinor = roundMinorHalfUp(unitPriceMinor * qty.hundredths, 100n);
      const lineGrossMinor = lineNetMinor + vatMinor;
      netTotalMinor += lineNetMinor;
      vatTotalMinor += vatMinor;

      normalizedLines.push({
        description: lineDescription,
        quantity: qty.text,
        unitPriceMinor: unitPriceMinor.toString(10),
        netMinor: lineNetMinor.toString(10),
        vatMinor: vatMinor.toString(10),
        grossMinor: lineGrossMinor.toString(10),
      });
      proposalLines.push({
        description: `${lineDescription} (qty=${qty.text})`,
        baseAmount: lineNetMinor,
        vatAmount: vatMinor,
      });
    }

    const grossTotalMinor = netTotalMinor + vatTotalMinor;
    const warnings: string[] = [];

    if (ctx.countryPack?.country === 'DE' || ctx.countryPackExtensions2027?.packCode === 'DE') {
      const preFlight = validateEn16931PreFlight({
        invoiceId: ctx.idempotencyKey ?? 'PROPOSAL',
        issueDate: issueDate ?? undefined,
        invoiceTypeCode: '380',
        currencyCode,
        sellerName: 'TENANT_SELLER',
        sellerTaxId: 'TENANT_TAX_ID',
        buyerName,
        paymentMeansCode: paymentMeansCode ?? undefined,
        netTotalMinor,
        vatTotalMinor,
        grossTotalMinor,
      });
      for (const v of preFlight.violations) {
        warnings.push(`${v.code} (${v.btRef}): ${v.message}`);
      }
    }

    const domainPayload = {
      kind: 'invoicing.sales_invoice.proposal' as const,
      buyerName,
      buyerTaxId,
      currencyCode,
      issueDate: issueDate ?? null,
      paymentMeansCode,
      netTotalMinor: netTotalMinor.toString(10),
      vatTotalMinor: vatTotalMinor.toString(10),
      grossTotalMinor: grossTotalMinor.toString(10),
      lines: normalizedLines,
    };

    return this.signWithIdempotency(
      ctx,
      AccessModule.INVOICING,
      'propose_sales_invoice',
      domainPayload,
      proposalLines,
      warnings,
    );
  }

  private async proposeLeaveRequest(args: Record<string, unknown>, ctx: AiExecutionContext) {
    rejectUnknownKeys(
      args,
      ['employeeId', 'leaveType', 'startDate', 'endDate', 'days', 'reason'],
      'propose_leave_request',
    );
    const employeeId = this.parseOptionalPositiveInt(args.employeeId, 'employeeId', 1, 1_000_000_000, 0);
    if (employeeId < 1) {
      throw new McpProblemException(
        makeProblem(
          400,
          'MISSING_EMPLOYEE_ID',
          'Valid positive employeeId is required',
          'Field "employeeId" must be a positive integer.',
          'Provide a valid positive integer employeeId.',
          'employeeId',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    const leaveType = requireNonEmptyString(args, 'leaveType', 32);
    if (!(VALID_LEAVE_TYPES as readonly string[]).includes(leaveType)) {
      throw new McpProblemException(
        makeProblem(
          400,
          'INVALID_LEAVE_TYPE',
          'Unsupported leaveType',
          `Field "leaveType" must be one of ${VALID_LEAVE_TYPES.join(', ')}.`,
          `Use one of ${VALID_LEAVE_TYPES.join(', ')} for "leaveType".`,
          'leaveType',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    const startDate = requireNonEmptyString(
      args,
      'startDate',
      16,
      FLEX_DATE_RE,
      'Use YYYY-MM-DD or YYYY/MM/DD.',
    );
    const endDate = requireNonEmptyString(
      args,
      'endDate',
      16,
      FLEX_DATE_RE,
      'Use YYYY-MM-DD or YYYY/MM/DD.',
    );
    if (startDate > endDate) {
      throw new McpProblemException(
        makeProblem(
          400,
          'INVALID_DATE_RANGE',
          'Invalid leave date range',
          `startDate (${startDate}) cannot be after endDate (${endDate}).`,
          'Ensure startDate <= endDate.',
          'startDate',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    if (typeof args.days !== 'number' || !Number.isFinite(args.days) || args.days < 0.5 || args.days > 366) {
      throw new McpProblemException(
        makeProblem(
          400,
          'INVALID_LEAVE_DAYS',
          'Invalid leave duration in days',
          'Field "days" must be a number between 0.5 and 366.',
          'Provide "days" between 0.5 and 366.',
          'days',
          true,
        ),
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      );
    }
    const reason = optionalBoundedString(args, 'reason', 1000) ?? null;

    const domainPayload = {
      kind: 'hr.leave_request.proposal' as const,
      employeeId,
      leaveType,
      startDate,
      endDate,
      days: args.days,
      reason,
    };

    const proposalLines: ProposalLineInput[] = [
      {
        description: `leave:emp=${employeeId}:${leaveType}:${startDate}..${endDate}:days=${args.days}`,
        baseAmount: 0n,
        vatAmount: 0n,
      },
    ];

    return this.signWithIdempotency(
      ctx,
      AccessModule.HR,
      'propose_leave_request',
      domainPayload,
      proposalLines,
      [],
    );
  }

  /** Verifies a signed MCP proposal envelope (RBAC, HMAC-SHA256, expiry, single-use nonce, payload integrity). */
  async verifyProposalEnvelope<TPayload>(
    envelope: McpSignedProposalEnvelope<TPayload>,
    ctx: AiExecutionContext,
  ): Promise<McpSignedProposalEnvelope<TPayload>> {
    this.assertExecutionContext(ctx);
    const secret = this.requireSigningSecret();
    const accessReq = this.buildAccessRequest(ctx, envelope.proposal.module);

    await verifySignedCopilotProposal(
      accessReq,
      envelope.proposal,
      secret,
      this.nonceStore,
      ctx.nowMs ?? Date.now(),
    );

    const expectedFingerprint = sha256Hex(canonicalJsonRfc8785(envelope.domainPayload));
    if (expectedFingerprint !== envelope.idempotencyFingerprint) {
      throw new McpProblemException(
        makeProblem(
          403,
          'PROPOSAL_TAMPERED',
          'Proposal domain payload fingerprint mismatch',
          'The proposal domainPayload does not match its signed fingerprint.',
          'Discard the modified proposal and create a fresh proposal.',
          'domainPayload',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }

    const expectedSig = signCanonicalPayload(
      {
        proposal: envelope.proposal,
        domainPayload: envelope.domainPayload,
        idempotencyKey: envelope.idempotencyKey,
        idempotencyFingerprint: envelope.idempotencyFingerprint,
      },
      secret,
    );

    const gotBuf = Buffer.from(envelope.payloadSignature ?? '', 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');
    if (gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
      throw new McpProblemException(
        makeProblem(
          403,
          'INVALID_PROPOSAL_SIGNATURE',
          'Invalid proposal payload HMAC-SHA256 signature',
          'The proposal envelope HMAC-SHA256 signature verification failed.',
          'Do not modify signed proposal fields; request a new proposal.',
          'payloadSignature',
          false,
        ),
        JSON_RPC_ERROR_CODES.UNAUTHORIZED_OR_FORBIDDEN,
      );
    }

    return envelope;
  }
}
