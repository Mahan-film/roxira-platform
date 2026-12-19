import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';

/** Injection token for configuring AgenticTaintGuardService via NestJS DI. */
export const AGENTIC_TAINT_GUARD_OPTIONS = 'AGENTIC_TAINT_GUARD_OPTIONS';

/** Untrusted external content origins that taint an agent session (OWASP ASI01). */
export const UNTRUSTED_TAINT_SOURCES = [
  'OCR_DOCUMENT',
  'INBOUND_EMAIL',
  'EXTERNAL_WEBHOOK',
  'UNTRUSTED_RAG_CHUNK',
] as const;

export type TaintSourceType = (typeof UNTRUSTED_TAINT_SOURCES)[number];

/** Risk classification for agent-invoked tools (OWASP ASI02 / ASI03). */
export type ToolRiskClass =
  | 'READ_ONLY'
  | 'LOW_IMPACT_WRITE'
  | 'FINANCIAL_MUTATION'
  | 'PRIVILEGED_MUTATION';

export type StepUpMethod = 'WEBAUTHN' | 'OTP' | 'NONE';

export interface TaintSourceRecord {
  readonly sourceType: TaintSourceType;
  readonly sourceRef: string;
  readonly turnId: string;
  readonly recordedAtMs: number;
  readonly contentSha256?: string;
}

export interface RecordTaintInput {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly sourceType: TaintSourceType;
  readonly sourceRef: string;
  readonly turnId: string;
  readonly contentSha256?: string;
  readonly nowMs?: number;
}

export interface SessionProvenanceState {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly tainted: boolean;
  readonly taintSources: readonly TaintSourceRecord[];
  readonly updatedAtMs: number;
}

export interface ActorIdentity {
  readonly actorId: string;
  readonly actorKind: 'AI_AGENT' | 'HUMAN';
}

/**
 * Out-of-band human confirmation proof binding exact RFC 8785 JCS tool arguments,
 * distinct human approver identity, replay-protected nonce, expiry window, and
 * optional WebAuthn/OTP step-up verification.
 */
export interface HumanConfirmationProof {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly proposalDigestSha256: string;
  readonly signatureHex: string;
  readonly humanActorUserId: string;
  readonly aiActorId: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly stepUpVerified: boolean;
  readonly stepUpMethod: StepUpMethod;
}

export interface CreateConfirmationProofInput {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly riskClass: ToolRiskClass;
  readonly args: Record<string, unknown>;
  readonly amountMinor?: bigint;
  readonly humanActorUserId: string;
  readonly aiActorId: string;
  readonly stepUpVerified: boolean;
  readonly stepUpMethod?: StepUpMethod;
  readonly nonce?: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}

export interface ToolExecutionRequest {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly riskClass: ToolRiskClass;
  readonly args: Record<string, unknown>;
  /** Exact minor units in bigint; required for FINANCIAL_MUTATION (fail closed if missing or negative). */
  readonly amountMinor?: bigint;
  readonly actor: ActorIdentity;
  readonly confirmation?: HumanConfirmationProof;
  readonly nowMs?: number;
}

export interface ToolExecutionDecision {
  readonly allowed: true;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly riskClass: ToolRiskClass;
  readonly tainted: boolean;
  readonly verifiedHumanConfirmation: boolean;
  readonly verifiedStepUp: boolean;
  readonly proposalDigestSha256: string;
  readonly taintSources: readonly TaintSourceType[];
  readonly reason: string;
}

export interface TenantCircuitBreakerPolicy {
  readonly windowMs: number;
  readonly maxTokensPerWindow: bigint;
  readonly maxMutationsPerWindow: bigint;
  readonly stepUpThresholdMinor: bigint;
}

export interface BudgetConsumeInput {
  readonly tenantId: string;
  readonly tokens?: bigint;
  readonly mutations?: bigint;
  readonly nowMs?: number;
}

export interface BudgetSnapshot {
  readonly tenantId: string;
  readonly windowMs: number;
  readonly windowStartMs: number;
  readonly tokensUsed: bigint;
  readonly maxTokensPerWindow: bigint;
  readonly mutationsUsed: bigint;
  readonly maxMutationsPerWindow: bigint;
}

export interface AgenticTaintGuardOptions {
  /** HMAC-SHA256 secret used to sign/verify out-of-band human confirmation proofs. */
  readonly signingSecret?: string;
  /** Default rolling-window budget and step-up threshold policy (pure bigint counters). */
  readonly defaultPolicy?: Partial<TenantCircuitBreakerPolicy>;
  /** When true, require out-of-band proof even on untainted FINANCIAL/PRIVILEGED mutations. */
  readonly requireConfirmationWhenUntainted?: boolean;
}

export type TaintedMutationReasonCode =
  | 'MISSING_TENANT_SCOPE'
  | 'MISSING_SESSION_ID'
  | 'INVALID_TAINT_SOURCE'
  | 'INVALID_ARGS_PAYLOAD'
  | 'INVALID_AMOUNT_MINOR'
  | 'SESSION_TAINTED_MISSING_CONFIRMATION'
  | 'TENANT_MISMATCH'
  | 'SESSION_MISMATCH'
  | 'TOOL_MISMATCH'
  | 'ACTOR_SEPARATION_VIOLATION'
  | 'PROOF_NOT_YET_VALID'
  | 'PROOF_EXPIRED'
  | 'MISSING_SIGNING_SECRET'
  | 'INVALID_HMAC_SIGNATURE'
  | 'PROPOSAL_DIGEST_MISMATCH'
  | 'NONCE_REPLAYED'
  | 'STEP_UP_REQUIRED';

export interface TaintedMutationErrorDetail {
  readonly code: TaintedMutationReasonCode;
  readonly tenantId?: string;
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly taintSources?: readonly TaintSourceType[];
}

/**
 * Deterministic HTTP 403 thrown whenever an agentic tool execution violates
 * taint provenance, actor separation, JCS HMAC proof binding, replay, or step-up policy.
 */
export class TaintedMutationBlockedException extends ForbiddenException {
  readonly code: TaintedMutationReasonCode;
  readonly tenantId?: string;
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly taintSources?: readonly TaintSourceType[];

  constructor(message: string, detail: TaintedMutationErrorDetail) {
    super({
      statusCode: HttpStatus.FORBIDDEN,
      error: 'TaintedMutationBlocked',
      message,
      code: detail.code,
      ...(detail.tenantId !== undefined ? { tenantId: detail.tenantId } : {}),
      ...(detail.sessionId !== undefined ? { sessionId: detail.sessionId } : {}),
      ...(detail.toolName !== undefined ? { toolName: detail.toolName } : {}),
      ...(detail.taintSources !== undefined ? { taintSources: detail.taintSources } : {}),
    });
    this.code = detail.code;
    this.tenantId = detail.tenantId;
    this.sessionId = detail.sessionId;
    this.toolName = detail.toolName;
    this.taintSources = detail.taintSources;
  }
}

/**
 * Deterministic HTTP 429 thrown when a tenant exceeds its rolling-window token or
 * mutation circuit-breaker budget (pure bigint integer counters).
 */
export class CircuitBreakerExceededException extends HttpException {
  readonly tenantId: string;
  readonly limitType: 'TOKENS' | 'MUTATIONS';
  readonly used: string;
  readonly limit: string;
  readonly windowMs: number;

  constructor(params: {
    tenantId: string;
    limitType: 'TOKENS' | 'MUTATIONS';
    used: bigint;
    limit: bigint;
    windowMs: number;
  }) {
    const usedStr = params.used.toString(10);
    const limitStr = params.limit.toString(10);
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'CircuitBreakerExceeded',
        message: `Tenant ${params.limitType} budget exceeded (${usedStr}/${limitStr} in ${params.windowMs}ms window).`,
        limitType: params.limitType,
        used: usedStr,
        limit: limitStr,
        windowMs: params.windowMs,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    this.tenantId = params.tenantId;
    this.limitType = params.limitType;
    this.used = usedStr;
    this.limit = limitStr;
    this.windowMs = params.windowMs;
  }
}
