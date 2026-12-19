/**
 * Pluggable Bring-Your-Own Accredited Service Provider (BYO-ASP) E-Invoicing
 * Adapter Registry (#1137).
 *
 * Design guarantees:
 * - Provider-neutral contract across PEPPOL_PINT_AE, PEPPOL_PINT_OM, ZATCA_FATOORA,
 *   LHDN_MYINVOIS, and XRECHNUNG_PEPPOL.
 * - Tenant switches ASP provider purely by changing its binding configuration.
 * - Zero plaintext credentials stored: only opaque vault `credentialRefId` UUIDs.
 * - Deterministic SHA-256 idempotency envelope: identical `(tenantId, idempotencyKey)`
 *   with altered XML/JSON payload raises HTTP 409 (`AspIdempotencyConflictError`).
 * - Canonical status state machine with fail-closed transition enforcement.
 * - Fail-closed tenant isolation executed inside `TenantScope.run(tenantId, ...)`.
 */

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';

export const SUPPORTED_EINVOICING_PROFILES = [
  'PEPPOL_PINT_AE',
  'PEPPOL_PINT_OM',
  'ZATCA_FATOORA',
  'LHDN_MYINVOIS',
  'XRECHNUNG_PEPPOL',
] as const;

export type EInvoicingProfile = (typeof SUPPORTED_EINVOICING_PROFILES)[number];

export type AspSubmissionStatus =
  | 'QUEUED'
  | 'SUBMITTED'
  | 'CLEARED'
  | 'REPORTED'
  | 'REJECTED_RETRYABLE'
  | 'REJECTED_FINAL';

export type AspPayloadFormat = 'XML' | 'JSON';

export type AspEnvironment = 'sandbox' | 'production';

export const ALLOWED_ASP_STATUS_TRANSITIONS: Readonly<
  Record<AspSubmissionStatus, readonly AspSubmissionStatus[]>
> = Object.freeze({
  QUEUED: Object.freeze<AspSubmissionStatus[]>([
    'SUBMITTED',
    'REJECTED_RETRYABLE',
    'REJECTED_FINAL',
  ]),
  SUBMITTED: Object.freeze<AspSubmissionStatus[]>([
    'CLEARED',
    'REPORTED',
    'REJECTED_RETRYABLE',
    'REJECTED_FINAL',
  ]),
  REJECTED_RETRYABLE: Object.freeze<AspSubmissionStatus[]>([
    'QUEUED',
    'SUBMITTED',
    'REJECTED_FINAL',
  ]),
  CLEARED: Object.freeze<AspSubmissionStatus[]>([]),
  REPORTED: Object.freeze<AspSubmissionStatus[]>([]),
  REJECTED_FINAL: Object.freeze<AspSubmissionStatus[]>([]),
});

const TERMINAL_STATUSES: ReadonlySet<AspSubmissionStatus> = new Set([
  'CLEARED',
  'REPORTED',
  'REJECTED_FINAL',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AspIdempotencyConflictError extends ConflictException {
  constructor(idempotencyKey: string, expectedDigest: string, receivedDigest: string) {
    super(
      `Idempotency key "${idempotencyKey}" was already used with a different payload digest (expected ${expectedDigest}, received ${receivedDigest}).`,
    );
    this.name = 'AspIdempotencyConflictError';
  }
}

export class AspInvalidStatusTransitionError extends ConflictException {
  constructor(from: AspSubmissionStatus, to: AspSubmissionStatus) {
    super(`Invalid ASP submission status transition: ${from} -> ${to}.`);
    this.name = 'AspInvalidStatusTransitionError';
  }
}

export class AspTenantIsolationError extends ForbiddenException {
  constructor(message: string) {
    super(message);
    this.name = 'AspTenantIsolationError';
  }
}

export class AspConfigurationError extends BadRequestException {
  constructor(message: string) {
    super(message);
    this.name = 'AspConfigurationError';
  }
}

export class AspSubmissionNotFoundError extends NotFoundException {
  constructor(submissionId: string) {
    super(`ASP submission "${submissionId}" was not found for this tenant.`);
    this.name = 'AspSubmissionNotFoundError';
  }
}

/**
 * Minimal runner contract compatible with `modules/access/services/tenant-scope.ts`
 * `TenantScope`, enabling strict RLS scoping in production and deterministic unit tests.
 */
export interface AspTenantScopeRunner {
  run<T>(tenantId: string, fn: (manager?: unknown) => Promise<T>): Promise<T>;
}

export interface TenantAspBinding {
  readonly tenantId: string;
  readonly entityTin: string;
  readonly profile: EInvoicingProfile;
  readonly providerId: string;
  /** Opaque UUID referencing a secret in the external vault; never plaintext credentials. */
  readonly credentialRefId: string;
  readonly environment: AspEnvironment;
  readonly enabled: boolean;
  readonly updatedAt: string;
}

export interface AspExecutionContext {
  readonly tenantId: string;
  readonly entityTin: string;
  readonly profile: EInvoicingProfile;
  readonly credentialRefId: string;
  readonly environment: AspEnvironment;
}

export interface AspSubmitRequest {
  readonly submissionId: string;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly payloadFormat: AspPayloadFormat;
  readonly payload: string;
  readonly invoiceId: string;
}

export interface AspSubmitResponse {
  readonly providerSubmissionId: string;
  readonly status: Exclude<AspSubmissionStatus, 'QUEUED'>;
  readonly rejectionCode?: string;
  readonly rejectionMessage?: string;
  readonly rawReference?: string;
}

export interface AspReceiveRequest {
  readonly sinceIso?: string;
  readonly cursor?: string;
}

export interface AspReceiveResponse {
  readonly documents: readonly {
    readonly providerDocumentId: string;
    readonly payloadFormat: AspPayloadFormat;
    readonly payload: string;
    readonly receivedAt: string;
  }[];
  readonly nextCursor?: string;
}

export interface AspStatusResponse {
  readonly providerSubmissionId: string;
  readonly status: AspSubmissionStatus;
  readonly rejectionCode?: string;
  readonly rejectionMessage?: string;
  readonly updatedAt: string;
}

/**
 * Provider-neutral BYO-ASP adapter contract. Implementations resolve vault credentials
 * strictly via `context.credentialRefId` at execution time and never persist secrets.
 */
export interface EInvoicingAspAdapter {
  readonly providerId: string;
  readonly supportedProfiles: readonly EInvoicingProfile[];
  submit(request: AspSubmitRequest, context: AspExecutionContext): Promise<AspSubmitResponse>;
  receive?(request: AspReceiveRequest, context: AspExecutionContext): Promise<AspReceiveResponse>;
  pollStatus(
    providerSubmissionId: string,
    context: AspExecutionContext,
  ): Promise<AspStatusResponse>;
  verifyWebhookSignature?(
    rawBody: string,
    signatureHeader: string,
    context: AspExecutionContext,
  ): Promise<boolean>;
}

export interface AspIdempotencyEnvelope {
  readonly tenantId: string;
  readonly entityTin: string;
  readonly profile: EInvoicingProfile;
  readonly idempotencyKey: string;
  readonly payloadFormat: AspPayloadFormat;
  readonly payloadDigest: string;
}

export interface AspSubmissionRecord {
  readonly submissionId: string;
  readonly tenantId: string;
  readonly entityTin: string;
  readonly profile: EInvoicingProfile;
  readonly providerId: string;
  readonly credentialRefId: string;
  readonly invoiceId: string;
  readonly idempotencyKey: string;
  readonly payloadFormat: AspPayloadFormat;
  readonly payloadDigest: string;
  readonly status: AspSubmissionStatus;
  readonly statusHistory: readonly AspSubmissionStatus[];
  readonly providerSubmissionId?: string;
  readonly rejectionCode?: string;
  readonly rejectionMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubmitInvoiceInput {
  readonly tenantId: string;
  readonly entityTin: string;
  readonly profile: EInvoicingProfile;
  readonly invoiceId: string;
  readonly idempotencyKey: string;
  readonly payloadFormat: AspPayloadFormat;
  readonly payload: string | Record<string, unknown>;
}

export interface SubmitInvoiceResult {
  readonly submission: AspSubmissionRecord;
  readonly replayed: boolean;
}

export function assertValidUuid(value: string | undefined | null, label: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new AspConfigurationError(`${label} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

function assertTenantId(tenantId: string | undefined | null): string {
  if (typeof tenantId !== 'string' || !UUID_RE.test(tenantId.trim())) {
    throw new AspTenantIsolationError('A valid tenantId UUID is required (fail closed).');
  }
  return tenantId.trim().toLowerCase();
}

function assertProfile(profile: string): EInvoicingProfile {
  if (!SUPPORTED_EINVOICING_PROFILES.includes(profile as EInvoicingProfile)) {
    throw new AspConfigurationError(`Unsupported e-invoicing profile: "${profile}".`);
  }
  return profile as EInvoicingProfile;
}

function canonicalizeJson(value: unknown): string {
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(',')}}`;
}

function normalizePayloadString(
  payloadFormat: AspPayloadFormat,
  payload: string | Record<string, unknown>,
): string {
  if (payloadFormat === 'XML') {
    if (typeof payload !== 'string' || payload.trim().length === 0) {
      throw new AspConfigurationError('XML payload must be a non-empty string.');
    }
    return payload.trim();
  }
  if (typeof payload === 'string') {
    if (payload.trim().length === 0) {
      throw new AspConfigurationError('JSON payload must be non-empty.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new AspConfigurationError('JSON payload string is not valid JSON.');
    }
    return canonicalizeJson(parsed);
  }
  return canonicalizeJson(payload);
}

/**
 * Computes a deterministic SHA-256 hex digest over tenant/entity/profile context
 * and the canonicalized XML or JSON payload.
 */
export function computeAspPayloadDigest(
  tenantId: string,
  entityTin: string,
  profile: EInvoicingProfile,
  payloadFormat: AspPayloadFormat,
  payload: string | Record<string, unknown>,
): string {
  const normalizedPayload = normalizePayloadString(payloadFormat, payload);
  const envelopeInput = JSON.stringify({
    tenantId,
    entityTin,
    profile,
    payloadFormat,
    normalizedPayload,
  });
  return createHash('sha256').update(envelopeInput, 'utf8').digest('hex');
}

export function isTerminalAspStatus(status: AspSubmissionStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function canTransitionAspStatus(
  from: AspSubmissionStatus,
  to: AspSubmissionStatus,
): boolean {
  return ALLOWED_ASP_STATUS_TRANSITIONS[from].includes(to);
}

export function assertAspStatusTransition(
  from: AspSubmissionStatus,
  to: AspSubmissionStatus,
): void {
  if (!canTransitionAspStatus(from, to)) {
    throw new AspInvalidStatusTransitionError(from, to);
  }
}

const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'NETWORK_TIMEOUT',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_5XX',
  'CONNECTION_RESET',
  'TEMPORARY_FAILURE',
]);

/**
 * Classifies an ASP rejection or transport failure into canonical retryable vs final status.
 * Fails safe to `REJECTED_FINAL` for unknown client-side validation rejections.
 */
export function classifyAspRejection(
  code: string | undefined,
  httpStatus?: number,
): 'REJECTED_RETRYABLE' | 'REJECTED_FINAL' {
  if (httpStatus !== undefined) {
    if (httpStatus === 408 || httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
      return 'REJECTED_RETRYABLE';
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return 'REJECTED_FINAL';
    }
  }
  if (code && RETRYABLE_ERROR_CODES.has(code.trim().toUpperCase())) {
    return 'REJECTED_RETRYABLE';
  }
  return 'REJECTED_FINAL';
}

function bindingKey(tenantId: string, entityTin: string, profile: EInvoicingProfile): string {
  return `${tenantId}::${entityTin}::${profile}`;
}

function idempotencyMapKey(tenantId: string, idempotencyKey: string): string {
  return `${tenantId}::${idempotencyKey}`;
}

let submissionSeq = 0;

function nextSubmissionId(): string {
  submissionSeq += 1;
  return `asp-sub-${Date.now()}-${submissionSeq}`;
}

export interface AspAdapterRegistryOptions {
  readonly tenantScope?: AspTenantScopeRunner;
  readonly clock?: () => Date;
}

/**
 * In-memory pluggable registry and orchestrator for BYO-ASP adapters.
 * Stores only opaque `credentialRefId` UUIDs and submission metadata; all
 * tenant-facing operations execute through `TenantScope` when supplied and
 * fail closed on missing/invalid `tenantId`.
 */
export class AspAdapterRegistry {
  private readonly adapters = new Map<string, EInvoicingAspAdapter>();
  private readonly bindings = new Map<string, TenantAspBinding>();
  private readonly submissions = new Map<string, AspSubmissionRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly tenantScope?: AspTenantScopeRunner;
  private readonly clock: () => Date;

  constructor(options: AspAdapterRegistryOptions = {}) {
    this.tenantScope = options.tenantScope;
    this.clock = options.clock ?? (() => new Date());
  }

  private async runInTenantScope<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const validTenantId = assertTenantId(tenantId);
    if (this.tenantScope) {
      return this.tenantScope.run(validTenantId, () => fn());
    }
    return fn();
  }

  registerAdapter(adapter: EInvoicingAspAdapter): void {
    const id = adapter.providerId?.trim();
    if (!id) {
      throw new AspConfigurationError('ASP adapter providerId must be a non-empty string.');
    }
    if (!adapter.supportedProfiles || adapter.supportedProfiles.length === 0) {
      throw new AspConfigurationError(
        `ASP adapter "${id}" must declare at least one supported profile.`,
      );
    }
    for (const profile of adapter.supportedProfiles) {
      assertProfile(profile);
    }
    this.adapters.set(id, adapter);
  }

  getAdapter(providerId: string): EInvoicingAspAdapter | undefined {
    return this.adapters.get(providerId.trim());
  }

  listAdaptersForProfile(profile: EInvoicingProfile): readonly EInvoicingAspAdapter[] {
    assertProfile(profile);
    return Array.from(this.adapters.values()).filter((adapter) =>
      adapter.supportedProfiles.includes(profile),
    );
  }

  /**
   * Binds a tenant entity + e-invoicing profile to a registered ASP provider and an
   * opaque vault `credentialRefId` UUID. Updating this binding switches the tenant's
   * ASP provider with zero code changes (#1137).
   */
  async bindTenantProvider(input: {
    tenantId: string;
    entityTin: string;
    profile: EInvoicingProfile;
    providerId: string;
    credentialRefId: string;
    environment: AspEnvironment;
    enabled?: boolean;
  }): Promise<TenantAspBinding> {
    const validTenantId = assertTenantId(input.tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const entityTin = input.entityTin?.trim();
      if (!entityTin) {
        throw new AspConfigurationError('entityTin is required.');
      }
      const profile = assertProfile(input.profile);
      const adapter = this.adapters.get(input.providerId?.trim() ?? '');
      if (!adapter) {
        throw new AspConfigurationError(`ASP provider "${input.providerId}" is not registered.`);
      }
      if (!adapter.supportedProfiles.includes(profile)) {
        throw new AspConfigurationError(
          `ASP provider "${adapter.providerId}" does not support profile "${profile}".`,
        );
      }
      // Strictly reject plaintext secrets/keys: only opaque vault UUID references allowed.
      const credentialRefId = assertValidUuid(input.credentialRefId, 'credentialRefId');

      const binding: TenantAspBinding = Object.freeze({
        tenantId: validTenantId,
        entityTin,
        profile,
        providerId: adapter.providerId,
        credentialRefId,
        environment: input.environment,
        enabled: input.enabled ?? true,
        updatedAt: this.clock().toISOString(),
      });
      this.bindings.set(bindingKey(validTenantId, entityTin, profile), binding);
      return binding;
    });
  }

  async getTenantBinding(
    tenantId: string,
    entityTin: string,
    profile: EInvoicingProfile,
  ): Promise<TenantAspBinding | null> {
    const validTenantId = assertTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const validProfile = assertProfile(profile);
      return this.bindings.get(bindingKey(validTenantId, entityTin.trim(), validProfile)) ?? null;
    });
  }

  async submitInvoice(input: SubmitInvoiceInput): Promise<SubmitInvoiceResult> {
    const validTenantId = assertTenantId(input.tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const entityTin = input.entityTin?.trim();
      if (!entityTin) {
        throw new AspConfigurationError('entityTin is required.');
      }
      const profile = assertProfile(input.profile);
      const idempotencyKey = input.idempotencyKey?.trim();
      if (!idempotencyKey) {
        throw new AspConfigurationError('idempotencyKey is required.');
      }
      const invoiceId = input.invoiceId?.trim();
      if (!invoiceId) {
        throw new AspConfigurationError('invoiceId is required.');
      }

      const normalizedPayload = normalizePayloadString(input.payloadFormat, input.payload);
      const payloadDigest = computeAspPayloadDigest(
        validTenantId,
        entityTin,
        profile,
        input.payloadFormat,
        input.payload,
      );

      const idemKey = idempotencyMapKey(validTenantId, idempotencyKey);
      const existingId = this.idempotencyIndex.get(idemKey);
      if (existingId) {
        const existing = this.submissions.get(existingId);
        if (existing) {
          if (existing.payloadDigest !== payloadDigest) {
            throw new AspIdempotencyConflictError(
              idempotencyKey,
              existing.payloadDigest,
              payloadDigest,
            );
          }
          return { submission: existing, replayed: true };
        }
      }

      const binding = this.bindings.get(bindingKey(validTenantId, entityTin, profile));
      if (!binding || !binding.enabled) {
        throw new AspConfigurationError(
          `No enabled BYO-ASP binding configured for entity "${entityTin}" and profile "${profile}".`,
        );
      }

      const adapter = this.adapters.get(binding.providerId);
      if (!adapter) {
        throw new AspConfigurationError(`Bound ASP provider "${binding.providerId}" is missing.`);
      }

      const nowIso = this.clock().toISOString();
      const submissionId = nextSubmissionId();
      const queued: AspSubmissionRecord = Object.freeze({
        submissionId,
        tenantId: validTenantId,
        entityTin,
        profile,
        providerId: binding.providerId,
        credentialRefId: binding.credentialRefId,
        invoiceId,
        idempotencyKey,
        payloadFormat: input.payloadFormat,
        payloadDigest,
        status: 'QUEUED',
        statusHistory: Object.freeze<AspSubmissionStatus[]>(['QUEUED']),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      this.submissions.set(submissionId, queued);
      this.idempotencyIndex.set(idemKey, submissionId);

      const context: AspExecutionContext = Object.freeze({
        tenantId: validTenantId,
        entityTin,
        profile,
        credentialRefId: binding.credentialRefId,
        environment: binding.environment,
      });

      try {
        const response = await adapter.submit(
          {
            submissionId,
            idempotencyKey,
            payloadDigest,
            payloadFormat: input.payloadFormat,
            payload: normalizedPayload,
            invoiceId,
          },
          context,
        );
        assertAspStatusTransition('QUEUED', response.status);
        const updated: AspSubmissionRecord = Object.freeze({
          ...queued,
          status: response.status,
          statusHistory: Object.freeze([...queued.statusHistory, response.status]),
          providerSubmissionId: response.providerSubmissionId,
          rejectionCode: response.rejectionCode,
          rejectionMessage: response.rejectionMessage,
          updatedAt: this.clock().toISOString(),
        });
        this.submissions.set(submissionId, updated);
        return { submission: updated, replayed: false };
      } catch (err) {
        if (err instanceof AspInvalidStatusTransitionError) {
          throw err;
        }
        const errorObj = err as { code?: string; status?: number; message?: string };
        const classified = classifyAspRejection(errorObj.code, errorObj.status);
        const updated: AspSubmissionRecord = Object.freeze({
          ...queued,
          status: classified,
          statusHistory: Object.freeze([...queued.statusHistory, classified]),
          rejectionCode: errorObj.code ?? 'ADAPTER_ERROR',
          rejectionMessage: errorObj.message ?? 'ASP submission failed.',
          updatedAt: this.clock().toISOString(),
        });
        this.submissions.set(submissionId, updated);
        return { submission: updated, replayed: false };
      }
    });
  }

  async transitionSubmissionStatus(
    tenantId: string,
    submissionId: string,
    nextStatus: AspSubmissionStatus,
    details?: { rejectionCode?: string; rejectionMessage?: string },
  ): Promise<AspSubmissionRecord> {
    const validTenantId = assertTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const current = this.submissions.get(submissionId);
      if (!current || current.tenantId !== validTenantId) {
        throw new AspSubmissionNotFoundError(submissionId);
      }
      assertAspStatusTransition(current.status, nextStatus);
      const updated: AspSubmissionRecord = Object.freeze({
        ...current,
        status: nextStatus,
        statusHistory: Object.freeze([...current.statusHistory, nextStatus]),
        rejectionCode: details?.rejectionCode ?? current.rejectionCode,
        rejectionMessage: details?.rejectionMessage ?? current.rejectionMessage,
        updatedAt: this.clock().toISOString(),
      });
      this.submissions.set(submissionId, updated);
      return updated;
    });
  }

  async getSubmission(tenantId: string, submissionId: string): Promise<AspSubmissionRecord> {
    const validTenantId = assertTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      const current = this.submissions.get(submissionId);
      if (!current || current.tenantId !== validTenantId) {
        throw new AspSubmissionNotFoundError(submissionId);
      }
      return current;
    });
  }

  async listSubmissions(tenantId: string): Promise<readonly AspSubmissionRecord[]> {
    const validTenantId = assertTenantId(tenantId);
    return this.runInTenantScope(validTenantId, async () => {
      return Array.from(this.submissions.values()).filter((s) => s.tenantId === validTenantId);
    });
  }
}
