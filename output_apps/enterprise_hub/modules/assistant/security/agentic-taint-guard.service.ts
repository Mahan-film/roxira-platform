import * as crypto from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { TenantScope } from '../../access/services/tenant-scope';
import { canonicalJsonRfc8785 } from '../finance/copilot-proposal.adapter';
import {
  AGENTIC_TAINT_GUARD_OPTIONS,
  AgenticTaintGuardOptions,
  BudgetConsumeInput,
  BudgetSnapshot,
  CircuitBreakerExceededException,
  CreateConfirmationProofInput,
  HumanConfirmationProof,
  RecordTaintInput,
  SessionProvenanceState,
  StepUpMethod,
  TaintSourceRecord,
  TaintSourceType,
  TaintedMutationBlockedException,
  TenantCircuitBreakerPolicy,
  ToolExecutionDecision,
  ToolExecutionRequest,
  ToolRiskClass,
  UNTRUSTED_TAINT_SOURCES,
} from './agentic-taint-guard.types';

const DEFAULT_POLICY: TenantCircuitBreakerPolicy = {
  windowMs: 60 * 60_000,
  maxTokensPerWindow: 250_000n,
  maxMutationsPerWindow: 25n,
  stepUpThresholdMinor: 10_000_000n,
};

const DEFAULT_PROOF_TTL_MS = 5 * 60_000;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;
const VALID_TAINT_SOURCE_SET: ReadonlySet<string> = new Set(UNTRUSTED_TAINT_SOURCES);
const SENSITIVE_RISK_CLASSES: ReadonlySet<ToolRiskClass> = new Set<ToolRiskClass>([
  'FINANCIAL_MUTATION',
  'PRIVILEGED_MUTATION',
]);
const VALID_STEP_UP_METHODS: ReadonlySet<StepUpMethod> = new Set<StepUpMethod>([
  'WEBAUTHN',
  'OTP',
]);

interface BudgetEvent {
  readonly timestampMs: number;
  readonly tokens: bigint;
  readonly mutations: bigint;
}

interface InternalSessionState {
  tenantId: string;
  sessionId: string;
  tainted: boolean;
  taintSources: TaintSourceRecord[];
  updatedAtMs: number;
}

/**
 * Validates that a value can be safely serialized under RFC 8785 JCS without
 * lossy coercions (rejects NaN/Infinity, functions, symbols, cycles, non-plain objects).
 */
function assertCanonicalSafe(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') {
    return;
  }
  if (typeof value === 'bigint') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TaintedMutationBlockedException('Non-finite number in tool arguments payload.', {
        code: 'INVALID_ARGS_PAYLOAD',
      });
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new TaintedMutationBlockedException(`Unsupported value type "${typeof value}" in tool arguments.`, {
      code: 'INVALID_ARGS_PAYLOAD',
    });
  }
  if (seen.has(value)) {
    throw new TaintedMutationBlockedException('Circular reference in tool arguments payload.', {
      code: 'INVALID_ARGS_PAYLOAD',
    });
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertCanonicalSafe(item, seen);
    }
    seen.delete(value);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TaintedMutationBlockedException('Non-plain object in tool arguments payload.', {
      code: 'INVALID_ARGS_PAYLOAD',
    });
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    assertCanonicalSafe((value as Record<string, unknown>)[key], seen);
  }
  seen.delete(value);
}

/** Injective composite key so tenant/session identifiers cannot collide across delimiters. */
function scopedSessionKey(tenantId: string, sessionId: string): string {
  return `${tenantId.length}:${tenantId}|${sessionId.length}:${sessionId}`;
}

function scopedNonceKey(tenantId: string, nonce: string): string {
  return `${tenantId.length}:${tenantId}|${nonce.length}:${nonce}`;
}

function requireNonEmptyTenantId(tenantId: string | undefined | null): string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new TaintedMutationBlockedException('Tenant scope is required (fail-closed).', {
      code: 'MISSING_TENANT_SCOPE',
    });
  }
  return tenantId.trim();
}

function requireNonEmptySessionId(sessionId: string | undefined | null, tenantId: string): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new TaintedMutationBlockedException('Session id is required (fail-closed).', {
      code: 'MISSING_SESSION_ID',
      tenantId,
    });
  }
  return sessionId.trim();
}

function timingSafeHexEqual(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || !HEX_64_PATTERN.test(provided) || !HEX_64_PATTERN.test(expected)) {
    return false;
  }
  const left = Buffer.from(provided.toLowerCase(), 'hex');
  const right = Buffer.from(expected.toLowerCase(), 'hex');
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function freezeSessionState(state: InternalSessionState): SessionProvenanceState {
  return Object.freeze({
    tenantId: state.tenantId,
    sessionId: state.sessionId,
    tainted: state.tainted,
    taintSources: Object.freeze(state.taintSources.map((src) => Object.freeze({ ...src }))),
    updatedAtMs: state.updatedAtMs,
  });
}

function validatePolicy(policy: TenantCircuitBreakerPolicy): TenantCircuitBreakerPolicy {
  if (!Number.isFinite(policy.windowMs) || policy.windowMs <= 0) {
    throw new Error('Circuit-breaker windowMs must be a positive finite number.');
  }
  if (typeof policy.maxTokensPerWindow !== 'bigint' || policy.maxTokensPerWindow < 0n) {
    throw new Error('Circuit-breaker maxTokensPerWindow must be a non-negative bigint.');
  }
  if (typeof policy.maxMutationsPerWindow !== 'bigint' || policy.maxMutationsPerWindow < 0n) {
    throw new Error('Circuit-breaker maxMutationsPerWindow must be a non-negative bigint.');
  }
  if (typeof policy.stepUpThresholdMinor !== 'bigint' || policy.stepUpThresholdMinor < 0n) {
    throw new Error('Step-up threshold must be a non-negative bigint minor-unit value.');
  }
  return { ...policy };
}

/**
 * Deterministic runtime guard against OWASP Top 10 for Agentic Applications 2026:
 * - ASI01 (Indirect Prompt Injection): sticky tenant-scoped session taint provenance.
 * - ASI02/ASI03 (Confused Deputy / Excessive Agency): blocks financial and privileged tool
 *   mutations from tainted sessions unless verified with an out-of-band RFC 8785 JCS +
 *   HMAC-SHA256 human confirmation proof, distinct actor separation, replay-safe nonce,
 *   and pure-bigint WebAuthn/OTP step-up threshold check.
 * - Budget circuit breaker: per-tenant rolling-window token & mutation caps in pure bigint.
 */
@Injectable()
export class AgenticTaintGuardService {
  private readonly defaultPolicy: TenantCircuitBreakerPolicy;
  private readonly requireConfirmationWhenUntainted: boolean;
  private readonly signingSecretOverride?: string;

  private readonly sessions = new Map<string, InternalSessionState>();
  private readonly usedNonces = new Map<string, number>();
  private readonly tenantPolicies = new Map<string, TenantCircuitBreakerPolicy>();
  private readonly budgetEvents = new Map<string, BudgetEvent[]>();

  constructor(
    @Optional() private readonly tenantScope?: TenantScope,
    @Optional() @Inject(AGENTIC_TAINT_GUARD_OPTIONS) options?: AgenticTaintGuardOptions,
  ) {
    this.signingSecretOverride = options?.signingSecret;
    this.requireConfirmationWhenUntainted = options?.requireConfirmationWhenUntainted ?? false;
    this.defaultPolicy = validatePolicy({
      windowMs: options?.defaultPolicy?.windowMs ?? DEFAULT_POLICY.windowMs,
      maxTokensPerWindow: options?.defaultPolicy?.maxTokensPerWindow ?? DEFAULT_POLICY.maxTokensPerWindow,
      maxMutationsPerWindow: options?.defaultPolicy?.maxMutationsPerWindow ?? DEFAULT_POLICY.maxMutationsPerWindow,
      stepUpThresholdMinor: options?.defaultPolicy?.stepUpThresholdMinor ?? DEFAULT_POLICY.stepUpThresholdMinor,
    });
  }

  /** Runs a tenant-scoped operation inside TenantScope when available (always fail-closed on tenantId). */
  private async runInTenantScope<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const validTenantId = requireNonEmptyTenantId(tenantId);
    if (this.tenantScope) {
      return this.tenantScope.run(validTenantId, async () => fn());
    }
    return fn();
  }

  private resolveSigningSecret(tenantId: string, sessionId: string, toolName: string): string {
    const secret = this.signingSecretOverride ?? process.env.ASSISTANT_TAINT_GUARD_HMAC_SECRET;
    if (typeof secret !== 'string' || secret.trim().length === 0) {
      throw new TaintedMutationBlockedException('Missing HMAC signing secret for confirmation proof.', {
        code: 'MISSING_SIGNING_SECRET',
        tenantId,
        sessionId,
        toolName,
      });
    }
    return secret;
  }

  private resolveTenantPolicy(tenantId: string): TenantCircuitBreakerPolicy {
    return this.tenantPolicies.get(tenantId) ?? this.defaultPolicy;
  }

  /** Configures a tenant-specific rolling-window circuit-breaker and step-up threshold policy. */
  async setTenantPolicy(
    tenantId: string,
    overrides: Partial<TenantCircuitBreakerPolicy>,
  ): Promise<TenantCircuitBreakerPolicy> {
    const validTenantId = requireNonEmptyTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const current = this.resolveTenantPolicy(validTenantId);
      const merged = validatePolicy({
        windowMs: overrides.windowMs ?? current.windowMs,
        maxTokensPerWindow: overrides.maxTokensPerWindow ?? current.maxTokensPerWindow,
        maxMutationsPerWindow: overrides.maxMutationsPerWindow ?? current.maxMutationsPerWindow,
        stepUpThresholdMinor: overrides.stepUpThresholdMinor ?? current.stepUpThresholdMinor,
      });
      this.tenantPolicies.set(validTenantId, merged);
      return merged;
    });
  }

  /** Computes the deterministic RFC 8785 JCS SHA-256 hex digest binding exact canonical tool inputs. */
  computeProposalDigestSha256(input: {
    tenantId: string;
    sessionId: string;
    toolName: string;
    riskClass: ToolRiskClass;
    args: Record<string, unknown>;
    amountMinor?: bigint;
  }): string {
    const tenantId = requireNonEmptyTenantId(input.tenantId);
    const sessionId = requireNonEmptySessionId(input.sessionId, tenantId);
    assertCanonicalSafe(input.args);
    const canonicalPayload = {
      amountMinor: input.amountMinor === undefined ? null : input.amountMinor.toString(10),
      args: input.args,
      riskClass: input.riskClass,
      sessionId,
      tenantId,
      toolName: input.toolName,
    };
    const canonicalJson = canonicalJsonRfc8785(canonicalPayload);
    return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
  }

  private signProofEnvelope(
    envelope: Omit<HumanConfirmationProof, 'signatureHex'>,
    secret: string,
  ): string {
    assertCanonicalSafe(envelope);
    const canonicalEnvelope = canonicalJsonRfc8785(envelope);
    return crypto.createHmac('sha256', secret).update(canonicalEnvelope, 'utf8').digest('hex');
  }

  /**
   * Produces an out-of-band HMAC-SHA256 signed human confirmation proof bound to the exact
   * RFC 8785 JCS digest of the proposed tool call (used by human approval workflows / tests).
   */
  createHumanConfirmationProof(input: CreateConfirmationProofInput): HumanConfirmationProof {
    const tenantId = requireNonEmptyTenantId(input.tenantId);
    const sessionId = requireNonEmptySessionId(input.sessionId, tenantId);
    const humanActor = input.humanActorUserId?.trim() ?? '';
    const aiActor = input.aiActorId?.trim() ?? '';
    if (!humanActor || !aiActor || humanActor === aiActor) {
      throw new TaintedMutationBlockedException(
        'Human approver identity must be present and distinct from the AI actor.',
        {
          code: 'ACTOR_SEPARATION_VIOLATION',
          tenantId,
          sessionId,
          toolName: input.toolName,
        },
      );
    }
    if (input.riskClass === 'FINANCIAL_MUTATION') {
      if (typeof input.amountMinor !== 'bigint' || input.amountMinor < 0n) {
        throw new TaintedMutationBlockedException(
          'FINANCIAL_MUTATION requires a non-negative bigint amountMinor.',
          {
            code: 'INVALID_AMOUNT_MINOR',
            tenantId,
            sessionId,
            toolName: input.toolName,
          },
        );
      }
    }
    const secret = this.resolveSigningSecret(tenantId, sessionId, input.toolName);
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? DEFAULT_PROOF_TTL_MS;
    const stepUpMethod: StepUpMethod = input.stepUpMethod ?? (input.stepUpVerified ? 'WEBAUTHN' : 'NONE');
    const proposalDigestSha256 = this.computeProposalDigestSha256({
      tenantId,
      sessionId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      args: input.args,
      amountMinor: input.amountMinor,
    });
    const unsigned: Omit<HumanConfirmationProof, 'signatureHex'> = {
      tenantId,
      sessionId,
      toolName: input.toolName,
      proposalDigestSha256,
      humanActorUserId: humanActor,
      aiActorId: aiActor,
      nonce: input.nonce ?? crypto.randomBytes(16).toString('hex'),
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      stepUpVerified: input.stepUpVerified,
      stepUpMethod,
    };
    return {
      ...unsigned,
      signatureHex: this.signProofEnvelope(unsigned, secret),
    };
  }

  /**
   * Marks a tenant-scoped agent session as tainted after untrusted external content enters
   * the context window. Taint is monotonic (sticky) for the lifetime of the session.
   */
  async recordUntrustedContent(input: RecordTaintInput): Promise<SessionProvenanceState> {
    const tenantId = requireNonEmptyTenantId(input.tenantId);
    const sessionId = requireNonEmptySessionId(input.sessionId, tenantId);
    if (!VALID_TAINT_SOURCE_SET.has(input.sourceType)) {
      throw new TaintedMutationBlockedException(`Unknown taint source "${String(input.sourceType)}".`, {
        code: 'INVALID_TAINT_SOURCE',
        tenantId,
        sessionId,
      });
    }
    return this.runInTenantScope(tenantId, async () => {
      const nowMs = input.nowMs ?? Date.now();
      const key = scopedSessionKey(tenantId, sessionId);
      const existing = this.sessions.get(key);
      const record: TaintSourceRecord = {
        sourceType: input.sourceType,
        sourceRef: input.sourceRef,
        turnId: input.turnId,
        recordedAtMs: nowMs,
        ...(input.contentSha256 !== undefined ? { contentSha256: input.contentSha256 } : {}),
      };
      if (existing) {
        existing.tainted = true;
        existing.taintSources.push(record);
        existing.updatedAtMs = nowMs;
        return freezeSessionState(existing);
      }
      const created: InternalSessionState = {
        tenantId,
        sessionId,
        tainted: true,
        taintSources: [record],
        updatedAtMs: nowMs,
      };
      this.sessions.set(key, created);
      return freezeSessionState(created);
    });
  }

  /** Returns an immutable tenant-scoped snapshot of a session's taint provenance. */
  async getSessionProvenance(tenantId: string, sessionId: string): Promise<SessionProvenanceState> {
    const validTenantId = requireNonEmptyTenantId(tenantId);
    const validSessionId = requireNonEmptySessionId(sessionId, validTenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const existing = this.sessions.get(scopedSessionKey(validTenantId, validSessionId));
      if (!existing) {
        return Object.freeze({
          tenantId: validTenantId,
          sessionId: validSessionId,
          tainted: false,
          taintSources: Object.freeze([]),
          updatedAtMs: 0,
        });
      }
      return freezeSessionState(existing);
    });
  }

  /**
   * Authorizes an agent tool call against taint provenance, out-of-band human JCS HMAC
   * confirmation proof, pure-bigint step-up thresholds, replay protection, and tenant
   * mutation circuit-breaker budgets. Fails closed with HTTP 403 / 429 on any violation.
   */
  async authorizeToolExecution(request: ToolExecutionRequest): Promise<ToolExecutionDecision> {
    const tenantId = requireNonEmptyTenantId(request.tenantId);
    const sessionId = requireNonEmptySessionId(request.sessionId, tenantId);
    const nowMs = request.nowMs ?? Date.now();

    return this.runInTenantScope(tenantId, async () => {
      if (request.riskClass === 'FINANCIAL_MUTATION') {
        if (typeof request.amountMinor !== 'bigint' || request.amountMinor < 0n) {
          throw new TaintedMutationBlockedException(
            'FINANCIAL_MUTATION requires a non-negative bigint amountMinor.',
            {
              code: 'INVALID_AMOUNT_MINOR',
              tenantId,
              sessionId,
              toolName: request.toolName,
            },
          );
        }
      }

      const proposalDigestSha256 = this.computeProposalDigestSha256({
        tenantId,
        sessionId,
        toolName: request.toolName,
        riskClass: request.riskClass,
        args: request.args,
        amountMinor: request.amountMinor,
      });

      const state = this.sessions.get(scopedSessionKey(tenantId, sessionId));
      const tainted = state?.tainted ?? false;
      const taintSources = state ? state.taintSources.map((src) => src.sourceType) : [];
      const isSensitive = SENSITIVE_RISK_CLASSES.has(request.riskClass);

      const requiresConfirmation =
        isSensitive && (tainted || this.requireConfirmationWhenUntainted);

      let verifiedHumanConfirmation = false;
      let verifiedStepUp = false;

      if (requiresConfirmation || (isSensitive && request.confirmation !== undefined)) {
        const proof = request.confirmation;
        if (!proof) {
          throw new TaintedMutationBlockedException(
            `Blocked ${request.riskClass} tool "${request.toolName}" on tainted session without human confirmation proof.`,
            {
              code: 'SESSION_TAINTED_MISSING_CONFIRMATION',
              tenantId,
              sessionId,
              toolName: request.toolName,
              taintSources,
            },
          );
        }
        verifiedStepUp = this.verifyProofAndConsumeNonce({
          tenantId,
          sessionId,
          request,
          proof,
          expectedProposalDigest: proposalDigestSha256,
          taintSources,
          nowMs,
        });
        verifiedHumanConfirmation = true;
      }

      if (isSensitive) {
        this.consumeBudgetInternal(tenantId, 0n, 1n, nowMs);
      }

      return {
        allowed: true,
        tenantId,
        sessionId,
        toolName: request.toolName,
        riskClass: request.riskClass,
        tainted,
        verifiedHumanConfirmation,
        verifiedStepUp,
        proposalDigestSha256,
        taintSources,
        reason: verifiedHumanConfirmation
          ? 'Authorized with verified human JCS HMAC confirmation proof.'
          : tainted
            ? 'Authorized non-sensitive tool execution on tainted session.'
            : 'Authorized tool execution on untainted session.',
      };
    });
  }

  private verifyProofAndConsumeNonce(params: {
    tenantId: string;
    sessionId: string;
    request: ToolExecutionRequest;
    proof: HumanConfirmationProof;
    expectedProposalDigest: string;
    taintSources: readonly TaintSourceType[];
    nowMs: number;
  }): boolean {
    const { tenantId, sessionId, request, proof, expectedProposalDigest, taintSources, nowMs } = params;
    const baseDetail = {
      tenantId,
      sessionId,
      toolName: request.toolName,
      taintSources,
    };

    if (proof.tenantId !== tenantId) {
      throw new TaintedMutationBlockedException('Confirmation proof tenant does not match execution tenant.', {
        ...baseDetail,
        code: 'TENANT_MISMATCH',
      });
    }
    if (proof.sessionId !== sessionId) {
      throw new TaintedMutationBlockedException('Confirmation proof session does not match execution session.', {
        ...baseDetail,
        code: 'SESSION_MISMATCH',
      });
    }
    if (proof.toolName !== request.toolName) {
      throw new TaintedMutationBlockedException('Confirmation proof tool does not match execution tool.', {
        ...baseDetail,
        code: 'TOOL_MISMATCH',
      });
    }

    const humanActor = proof.humanActorUserId?.trim() ?? '';
    const aiActor = proof.aiActorId?.trim() ?? '';
    const requestActorId = request.actor?.actorId?.trim() ?? '';
    if (
      !humanActor ||
      !aiActor ||
      !requestActorId ||
      humanActor === aiActor ||
      (request.actor.actorKind === 'AI_AGENT' && (humanActor === requestActorId || aiActor !== requestActorId))
    ) {
      throw new TaintedMutationBlockedException(
        'Human approver must be distinct from the AI actor invoking the tool.',
        {
          ...baseDetail,
          code: 'ACTOR_SEPARATION_VIOLATION',
        },
      );
    }

    if (
      !Number.isFinite(proof.issuedAtMs) ||
      !Number.isFinite(proof.expiresAtMs) ||
      proof.expiresAtMs <= proof.issuedAtMs ||
      proof.issuedAtMs > nowMs
    ) {
      throw new TaintedMutationBlockedException('Confirmation proof timestamp window is invalid or not yet active.', {
        ...baseDetail,
        code: 'PROOF_NOT_YET_VALID',
      });
    }
    if (proof.expiresAtMs <= nowMs) {
      throw new TaintedMutationBlockedException('Confirmation proof has expired.', {
        ...baseDetail,
        code: 'PROOF_EXPIRED',
      });
    }

    const secret = this.resolveSigningSecret(tenantId, sessionId, request.toolName);
    const { signatureHex, ...unsigned } = proof;
    const expectedSig = this.signProofEnvelope(unsigned, secret);
    if (!timingSafeHexEqual(signatureHex, expectedSig)) {
      throw new TaintedMutationBlockedException('Invalid confirmation proof HMAC-SHA256 signature.', {
        ...baseDetail,
        code: 'INVALID_HMAC_SIGNATURE',
      });
    }

    if (!timingSafeHexEqual(proof.proposalDigestSha256, expectedProposalDigest)) {
      throw new TaintedMutationBlockedException(
        'Confirmation proof RFC 8785 JCS proposal digest does not match tool arguments.',
        {
          ...baseDetail,
          code: 'PROPOSAL_DIGEST_MISMATCH',
        },
      );
    }

    const policy = this.resolveTenantPolicy(tenantId);
    let verifiedStepUp = false;
    const amountMinor = request.amountMinor;
    const needsStepUp =
      request.riskClass === 'FINANCIAL_MUTATION' &&
      amountMinor !== undefined &&
      amountMinor >= policy.stepUpThresholdMinor;

    if (needsStepUp) {
      if (proof.stepUpVerified !== true || !VALID_STEP_UP_METHODS.has(proof.stepUpMethod)) {
        throw new TaintedMutationBlockedException(
          `Financial mutation of ${amountMinor.toString(10)} minor units requires WebAuthn/OTP step-up (threshold ${policy.stepUpThresholdMinor.toString(10)}).`,
          {
            ...baseDetail,
            code: 'STEP_UP_REQUIRED',
          },
        );
      }
      verifiedStepUp = true;
    } else if (proof.stepUpVerified === true && VALID_STEP_UP_METHODS.has(proof.stepUpMethod)) {
      verifiedStepUp = true;
    }

    // Consume nonce only after every stateless validation passes so invalid proofs cannot burn valid nonces.
    this.pruneExpiredNonces(nowMs);
    const nonce = proof.nonce?.trim() ?? '';
    if (!nonce) {
      throw new TaintedMutationBlockedException('Confirmation proof nonce is required.', {
        ...baseDetail,
        code: 'NONCE_REPLAYED',
      });
    }
    const nonceKey = scopedNonceKey(tenantId, nonce);
    if (this.usedNonces.has(nonceKey)) {
      throw new TaintedMutationBlockedException('Confirmation proof nonce has already been consumed.', {
        ...baseDetail,
        code: 'NONCE_REPLAYED',
      });
    }
    this.usedNonces.set(nonceKey, proof.expiresAtMs);

    return verifiedStepUp;
  }

  private pruneExpiredNonces(nowMs: number): void {
    for (const [key, expiresAtMs] of this.usedNonces) {
      if (expiresAtMs <= nowMs) {
        this.usedNonces.delete(key);
      }
    }
  }

  /** Consumes token and/or mutation budget inside the tenant's rolling window (pure bigint). */
  async consumeBudget(input: BudgetConsumeInput): Promise<BudgetSnapshot> {
    const tenantId = requireNonEmptyTenantId(input.tenantId);
    const tokens = input.tokens ?? 0n;
    const mutations = input.mutations ?? 0n;
    const nowMs = input.nowMs ?? Date.now();
    return this.runInTenantScope(tenantId, async () =>
      this.consumeBudgetInternal(tenantId, tokens, mutations, nowMs),
    );
  }

  /** Reads the tenant's current rolling-window token and mutation usage in pure bigint. */
  async getBudgetSnapshot(tenantId: string, nowMs = Date.now()): Promise<BudgetSnapshot> {
    const validTenantId = requireNonEmptyTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const policy = this.resolveTenantPolicy(validTenantId);
      const windowStartMs = nowMs - policy.windowMs;
      const active = this.pruneAndGetBudgetEvents(validTenantId, windowStartMs);
      let tokensUsed = 0n;
      let mutationsUsed = 0n;
      for (const evt of active) {
        tokensUsed += evt.tokens;
        mutationsUsed += evt.mutations;
      }
      return {
        tenantId: validTenantId,
        windowMs: policy.windowMs,
        windowStartMs,
        tokensUsed,
        maxTokensPerWindow: policy.maxTokensPerWindow,
        mutationsUsed,
        maxMutationsPerWindow: policy.maxMutationsPerWindow,
      };
    });
  }

  private pruneAndGetBudgetEvents(tenantId: string, windowStartMs: number): BudgetEvent[] {
    const events = this.budgetEvents.get(tenantId);
    if (!events || events.length === 0) {
      return [];
    }
    const active = events.filter((evt) => evt.timestampMs > windowStartMs);
    this.budgetEvents.set(tenantId, active);
    return active;
  }

  private consumeBudgetInternal(
    tenantId: string,
    tokens: bigint,
    mutations: bigint,
    nowMs: number,
  ): BudgetSnapshot {
    if (typeof tokens !== 'bigint' || tokens < 0n) {
      throw new Error('Budget tokens delta must be a non-negative bigint.');
    }
    if (typeof mutations !== 'bigint' || mutations < 0n) {
      throw new Error('Budget mutations delta must be a non-negative bigint.');
    }
    const policy = this.resolveTenantPolicy(tenantId);
    const windowStartMs = nowMs - policy.windowMs;
    const active = this.pruneAndGetBudgetEvents(tenantId, windowStartMs);

    let tokensUsed = 0n;
    let mutationsUsed = 0n;
    for (const evt of active) {
      tokensUsed += evt.tokens;
      mutationsUsed += evt.mutations;
    }

    const nextTokens = tokensUsed + tokens;
    if (nextTokens > policy.maxTokensPerWindow) {
      throw new CircuitBreakerExceededException({
        tenantId,
        limitType: 'TOKENS',
        used: nextTokens,
        limit: policy.maxTokensPerWindow,
        windowMs: policy.windowMs,
      });
    }

    const nextMutations = mutationsUsed + mutations;
    if (nextMutations > policy.maxMutationsPerWindow) {
      throw new CircuitBreakerExceededException({
        tenantId,
        limitType: 'MUTATIONS',
        used: nextMutations,
        limit: policy.maxMutationsPerWindow,
        windowMs: policy.windowMs,
      });
    }

    if (tokens > 0n || mutations > 0n) {
      active.push({ timestampMs: nowMs, tokens, mutations });
      this.budgetEvents.set(tenantId, active);
    }

    return {
      tenantId,
      windowMs: policy.windowMs,
      windowStartMs,
      tokensUsed: nextTokens,
      maxTokensPerWindow: policy.maxTokensPerWindow,
      mutationsUsed: nextMutations,
      maxMutationsPerWindow: policy.maxMutationsPerWindow,
    };
  }
}
