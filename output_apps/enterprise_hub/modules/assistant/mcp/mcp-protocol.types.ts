import * as crypto from 'crypto';
import { AccessContext } from '../../access/access-context';
import { AccessModule } from '../../access/catalogue';
import { DataClass, PolicyMode, ProviderClass } from '../../ai_policy/ai-data-policy';
import { CountryPack, CountryPackExtensions } from '../../country_packs/country-pack.types';
import { CountryPackExtensions2027 } from '../../country_packs/country-pack-2027-extensions';
import { AgentStepBudgetTracker } from '../../durable_workflows/step-budget.policy';
import { SignedCopilotProposal } from '../finance/copilot-proposal.adapter';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data: McpValidationProblem | Record<string, unknown>;
}

export interface JsonRpcSuccessResponse<T = unknown> {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: T;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<T = unknown> =
  | JsonRpcSuccessResponse<T>
  | JsonRpcErrorResponse;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED_OR_FORBIDDEN: -32001,
  BUDGET_EXHAUSTED: -32002,
  IDEMPOTENCY_CONFLICT: -32009,
} as const;

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06', '2025-06-18'] as const;
export type McpProtocolVersion = (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];

export interface McpInitializeParams {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  clientInfo?: {
    name?: string;
    version?: string;
  };
}

export interface McpInitializeResult {
  protocolVersion: McpProtocolVersion;
  capabilities: {
    tools: { listChanged: boolean };
    resources: { subscribe: boolean; listChanged: boolean };
  };
  serverInfo: {
    name: string;
    version: string;
  };
  instructions: string;
}

export interface McpJsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  requiresHumanConfirmation: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  module: AccessModule;
  requiredScope: string;
  acceptedScopes?: readonly string[];
  dataClass: DataClass;
  isExternalCall?: boolean;
  estimatedTokens?: number;
  requiresIdempotencyKey: boolean;
  annotations: McpToolAnnotations;
  inputSchema: McpJsonSchema;
}

export interface McpToolsListResult {
  tools: McpToolDefinition[];
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  requiredScope: string;
}

export interface McpResourcesListResult {
  resources: McpResourceDefinition[];
}

export interface McpToolCallParams {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolCallResult<T = unknown> {
  content: McpTextContent[];
  structuredContent: T;
  isError?: boolean;
}

/** Exact bigint minor-unit money representation; zero JS floats. */
export interface McpMinorMoney {
  minorUnits: string;
  currencyCode: string;
}

/** RFC 9457 Problem Details extended with self-healing hints for external AI agents. */
export interface McpValidationProblem {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  field?: string;
  retryable: boolean;
  suggestedFix: string;
}

export class McpProblemException extends Error {
  constructor(
    readonly problem: McpValidationProblem,
    readonly jsonRpcCode: number,
  ) {
    super(problem.detail);
    this.name = 'McpProblemException';
  }
}

/** Zero-trust execution context supplied by authenticated API/gateway callers. */
export interface AiExecutionContext {
  tenantId: string;
  actorUserId: string;
  actorType: 'ai';
  scopes: readonly string[];
  policyTier: PolicyMode;
  stepBudget: AgentStepBudgetTracker;
  providerClass?: ProviderClass;
  idempotencyKey?: string;
  access?: AccessContext;
  entitledModules?: readonly string[];
  countryPack?: CountryPack;
  countryPackExtensions?: CountryPackExtensions;
  countryPackExtensions2027?: CountryPackExtensions2027;
  nowMs?: number;
}

export interface McpSignedProposalEnvelope<TPayload = unknown> {
  proposal: SignedCopilotProposal;
  domainPayload: TPayload;
  idempotencyKey: string;
  idempotencyFingerprint: string;
  payloadSignature: string;
  requiresHumanConfirmation: true;
  executionMode: 'human_rbac_or_durable_workflow';
  warnings: string[];
}

export interface McpIdempotencyEntry {
  fingerprint: string;
  envelope: McpSignedProposalEnvelope<unknown>;
}

/** Idempotency store rejecting same-key / different-body calls with HTTP 409 semantics. */
export interface McpIdempotencyStore {
  get(tenantId: string, tool: string, idempotencyKey: string): Promise<McpIdempotencyEntry | undefined>;
  put(
    tenantId: string,
    tool: string,
    idempotencyKey: string,
    entry: McpIdempotencyEntry,
  ): Promise<void>;
}

export class InMemoryMcpIdempotencyStore implements McpIdempotencyStore {
  private readonly records = new Map<string, McpIdempotencyEntry>();

  private key(tenantId: string, tool: string, idempotencyKey: string): string {
    return JSON.stringify([tenantId, tool, idempotencyKey]);
  }

  async get(
    tenantId: string,
    tool: string,
    idempotencyKey: string,
  ): Promise<McpIdempotencyEntry | undefined> {
    return this.records.get(this.key(tenantId, tool, idempotencyKey));
  }

  async put(
    tenantId: string,
    tool: string,
    idempotencyKey: string,
    entry: McpIdempotencyEntry,
  ): Promise<void> {
    const recordKey = this.key(tenantId, tool, idempotencyKey);
    const existing = this.records.get(recordKey);
    if (existing) {
      if (existing.fingerprint !== entry.fingerprint) {
        throw new McpProblemException(
          {
            type: 'https://roxira.dev/problems/idempotency-conflict',
            title: 'Idempotency key reused with a different payload',
            status: 409,
            detail: `Idempotency key "${idempotencyKey}" was already stored with a different ${tool} payload.`,
            code: 'IDEMPOTENCY_CONFLICT',
            field: 'idempotencyKey',
            retryable: false,
            suggestedFix:
              'Generate a fresh idempotencyKey for the modified payload, or resend the identical payload.',
          },
          JSON_RPC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        );
      }
      return;
    }
    this.records.set(recordKey, entry);
  }
}

export interface McpTrialBalanceRow {
  accountCode: string;
  accountName: string;
  accountType: string;
  currencyCode: string;
  debitMinor: bigint;
  creditMinor: bigint;
  balanceMinor: bigint;
}

export interface McpAccountLedgerEntry {
  entryNumber: string;
  dateIso: string;
  description: string;
  debitMinor: bigint;
  creditMinor: bigint;
  runningBalanceMinor: bigint;
}

export interface McpPeriodLockRecord {
  id: number;
  periodStart: string;
  periodEnd: string;
  active: boolean;
  reason: string | null;
}

export interface McpSalesSummaryRow {
  currencyCode: string;
  invoiceCount: number;
  totalMinor: bigint;
  vatMinor: bigint;
}

export interface McpStockSummaryRow {
  sku: string;
  name: string;
  warehouseId?: number;
  quantity: string;
  minQuantity: string;
  lowStock: boolean;
  fifoValuationMinor: bigint;
  currencyCode: string;
}

export interface McpTaxCalendarEntry {
  id: string;
  title: string;
  regime: string;
  dueDateIso: string;
  period: string;
  mandatory: boolean;
}

/**
 * Read-only ERP data port executed strictly inside a `TenantScope.run(tenantId, ...)` callback.
 * Every monetary field uses `bigint` minor units so no JS float ever enters the read pipeline.
 */
export interface McpErpReadPort {
  getTrialBalance(tenantId: string): Promise<{
    currencyCode: string;
    balanced: boolean;
    totalDebitMinor: bigint;
    totalCreditMinor: bigint;
    rows: McpTrialBalanceRow[];
  }>;
  getAccountLedger(
    tenantId: string,
    accountCode: string,
    limit: number,
  ): Promise<{
    accountCode: string;
    accountName: string;
    currencyCode: string;
    openingBalanceMinor: bigint;
    closingBalanceMinor: bigint;
    entries: McpAccountLedgerEntry[];
  }>;
  getPeriodStatus(
    tenantId: string,
    asOfDate?: string,
  ): Promise<{
    asOfDate: string;
    locked: boolean;
    activeLocks: McpPeriodLockRecord[];
  }>;
  getSalesSummary(
    tenantId: string,
    filter: { fromDate?: string; toDate?: string },
  ): Promise<{
    fromDate: string | null;
    toDate: string | null;
    byCurrency: McpSalesSummaryRow[];
  }>;
  getStockSummary(
    tenantId: string,
    filter: { warehouseId?: number; lowStockOnly?: boolean; limit: number },
  ): Promise<{
    totalItems: number;
    lowStockCount: number;
    items: McpStockSummaryRow[];
  }>;
  getTaxAndHrCalendar(
    tenantId: string,
    filter: { fiscalYear?: number; month?: number; countryCode?: string },
  ): Promise<{
    fiscalYear: number;
    month: number | null;
    entries: McpTaxCalendarEntry[];
  }>;
}

export function sha256Hex(canonicalPayload: string): string {
  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}
