import * as crypto from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { TenantScope } from '../../access/services/tenant-scope';
import { OBJECT_STORE, sourceKey } from '../bulk/storage/object-store';

export const MS_PER_DAY = 86_400_000;
export const RAW_UPLOAD_RETENTION_REPOSITORY = 'RAW_UPLOAD_RETENTION_REPOSITORY';
export const RAW_UPLOAD_RETENTION_POLICIES = 'RAW_UPLOAD_RETENTION_POLICIES';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RetentionPolicyReviewStatus = 'DRAFT_PENDING_LEGAL_REVIEW' | 'LEGAL_APPROVED';

/**
 * Effective-dated retention policy configuration (Issue #1155 / R32).
 * Retention windows are never hardcoded in business logic: each pack registers
 * effective-dated rules so policy or statutory changes take effect by date.
 */
export interface RetentionPolicyConfig {
  id: string;
  /** Logical pack key (e.g. 'default' for the default pack or a regional pack key). */
  packKey: string;
  /** Inclusive ISO date ('YYYY-MM-DD'). */
  effectiveFrom: string;
  /** Optional inclusive ISO date ('YYYY-MM-DD'). Undefined means open-ended. */
  effectiveTo?: string;
  /** Days to retain raw uploaded source objects after cutover sign-off. */
  postSignOffRetentionDays: number;
  /** Mapping metadata must remain stored after raw upload deletion (R32). */
  preserveMappingAndReport: true;
  /** SHA-256 purge audit receipt must remain stored after raw upload deletion. */
  preserveAuditReceipt: true;
  /** Tracks lawyer review status required before production purge (#1155). */
  policyReviewStatus: RetentionPolicyReviewStatus;
}

export interface RawUploadRecord {
  uploadId: string;
  tenantId: string;
  objectKey: string;
  fileSha256: string;
  byteSize: number;
  cutoverSignedOffAt: Date | null;
  cutoverSignOffRef: string | null;
  /** Fail closed: only explicit boolean `false` allows purge. */
  legalHold: boolean | null | undefined;
  legalHoldReason?: string | null;
  mappingPreserved: boolean;
  reconciliationReportPreserved: boolean;
  alreadyPurgedAt?: Date | null;
  packKey?: string;
}

export type RetentionDecisionReason =
  | 'ELIGIBLE'
  | 'KEY_TENANT_MISMATCH'
  | 'ALREADY_PURGED'
  | 'LEGAL_HOLD'
  | 'LEGAL_HOLD_UNKNOWN'
  | 'NO_CUTOVER_SIGNOFF'
  | 'MAPPING_NOT_PRESERVED'
  | 'REPORT_NOT_PRESERVED'
  | 'INVALID_SHA256'
  | 'INVALID_BYTE_SIZE'
  | 'POLICY_MISSING'
  | 'POLICY_INVALID'
  | 'POLICY_PENDING_LEGAL_REVIEW'
  | 'GRACE_WINDOW_ACTIVE';

export interface RetentionEligibilityDecision {
  uploadId: string;
  tenantId: string;
  objectKey: string;
  eligible: boolean;
  reason: RetentionDecisionReason;
  purgeEligibleAt: string | null;
  daysRemaining: number | null;
  policyId: string | null;
  retentionDays: number | null;
}

export interface RawUploadPurgeAuditReceipt {
  receiptId: string;
  tenantId: string;
  uploadId: string;
  objectKey: string;
  fileSha256: string;
  byteSize: number;
  cutoverSignedOffAt: string;
  cutoverSignOffRef: string;
  purgedAt: string;
  policyId: string;
  retentionDays: number;
  mappingPreserved: true;
  reconciliationReportPreserved: true;
  receiptSha256: string;
}

export interface RawUploadPurgePlan {
  tenantId: string;
  evaluatedAt: string;
  eligible: RetentionEligibilityDecision[];
  blocked: RetentionEligibilityDecision[];
  totalBytesToReclaim: number;
}

export interface RawUploadPurgeBatchResult {
  tenantId: string;
  evaluatedAt: string;
  dryRun: boolean;
  purgedCount: number;
  skippedCount: number;
  failedCount: number;
  totalBytesReclaimed: number;
  receipts: RawUploadPurgeAuditReceipt[];
  blocked: RetentionEligibilityDecision[];
  failures: Array<{ uploadId: string; objectKey: string; error: string }>;
}

/** Port for database access; all implementations must enforce TenantScope and FORCE RLS. */
export interface RawUploadRetentionRepositoryPort {
  listCandidates(tenantId: string, manager: unknown): Promise<RawUploadRecord[]>;
  saveAuditReceipt(
    tenantId: string,
    receipt: RawUploadPurgeAuditReceipt,
    manager: unknown,
  ): Promise<void>;
  markRawObjectPurged(
    tenantId: string,
    uploadId: string,
    purgedAt: Date,
    receiptSha256: string,
    manager: unknown,
  ): Promise<void>;
}

/** Port for raw object storage deletion (compatible with ObjectStore in bulk/storage). */
export interface RawObjectStoragePort {
  remove(key: string): Promise<void>;
}

/** Port matching TenantScope.run(tenantId, fn). */
export interface TenantScopePort {
  run<T>(tenantId: string, fn: (manager: unknown) => Promise<T>): Promise<T>;
}

/** Canonical default policy entry (30 days post cutover sign-off, pending legal review per #1155). */
export const DEFAULT_RAW_UPLOAD_RETENTION_POLICY: RetentionPolicyConfig = {
  id: 'raw-upload-default-2026-01',
  packKey: 'default',
  effectiveFrom: '2026-01-01',
  postSignOffRetentionDays: 30,
  preserveMappingAndReport: true,
  preserveAuditReceipt: true,
  policyReviewStatus: 'DRAFT_PENDING_LEGAL_REVIEW',
};

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const [y, m, d] = value.split('-').map((part) => parseInt(part, 10));
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

function isValidDateInstance(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function computeReceiptDigest(
  payload: Omit<RawUploadPurgeAuditReceipt, 'receiptSha256'>,
): string {
  const canonical = JSON.stringify({
    receiptId: payload.receiptId,
    tenantId: payload.tenantId,
    uploadId: payload.uploadId,
    objectKey: payload.objectKey,
    fileSha256: payload.fileSha256.toLowerCase(),
    byteSize: payload.byteSize,
    cutoverSignedOffAt: payload.cutoverSignedOffAt,
    cutoverSignOffRef: payload.cutoverSignOffRef,
    purgedAt: payload.purgedAt,
    policyId: payload.policyId,
    retentionDays: payload.retentionDays,
    mappingPreserved: payload.mappingPreserved,
    reconciliationReportPreserved: payload.reconciliationReportPreserved,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function verifyAuditReceipt(receipt: RawUploadPurgeAuditReceipt): boolean {
  if (
    !receipt ||
    typeof receipt.receiptSha256 !== 'string' ||
    !SHA256_HEX_RE.test(receipt.receiptSha256) ||
    typeof receipt.fileSha256 !== 'string' ||
    !SHA256_HEX_RE.test(receipt.fileSha256)
  ) {
    return false;
  }
  const { receiptSha256, ...rest } = receipt;
  const expectedHex = computeReceiptDigest(rest);
  const actualBuf = Buffer.from(receiptSha256.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Raw upload retention calculator & batch-purge planner (Issue #1155 / R32).
 *
 * Guarantees:
 * - Effective-dated retention window per pack (30-day post-cutover-signoff default).
 * - Fail-closed legal review gate: draft policies calculate eligibility dates but
 *   cannot authorize object deletion until `policyReviewStatus === 'LEGAL_APPROVED'`.
 * - Fail-closed legal hold override: `legalHold !== false` blocks purge.
 * - Preserves mapping metadata, reconciliation report, and SHA-256 audit receipt
 *   after raw R2 object deletion.
 * - Writes receipt and purge mark inside `TenantScope` before issuing `storage.remove`
 *   so DB failures never delete an object without a receipt and storage failures roll back.
 */
@Injectable()
export class RawUploadRetentionService {
  private readonly policies: Array<{ order: number; config: RetentionPolicyConfig }> = [];
  private nextPolicyOrder = 0;

  constructor(
    @Inject(TenantScope) private readonly tenantScope: TenantScopePort,
    @Inject(RAW_UPLOAD_RETENTION_REPOSITORY)
    private readonly repository: RawUploadRetentionRepositoryPort,
    @Inject(OBJECT_STORE) private readonly storage: RawObjectStoragePort,
    @Optional()
    @Inject(RAW_UPLOAD_RETENTION_POLICIES)
    initialPolicies?: RetentionPolicyConfig[],
  ) {
    const seed = initialPolicies ?? [DEFAULT_RAW_UPLOAD_RETENTION_POLICY];
    for (const policy of seed) {
      this.registerPolicy(policy);
    }
  }

  registerPolicy(policy: RetentionPolicyConfig): void {
    const id = policy.id?.trim();
    const packKey = policy.packKey?.trim();
    if (!id || !packKey) {
      throw new Error('Retention policy requires non-empty id and packKey');
    }
    if (this.policies.some((entry) => entry.config.id === id)) {
      throw new Error(`Retention policy ${id} is already registered`);
    }
    if (!isValidIsoCalendarDate(policy.effectiveFrom)) {
      throw new Error(`Retention policy ${id} has invalid effectiveFrom date`);
    }
    if (policy.effectiveTo !== undefined && !isValidIsoCalendarDate(policy.effectiveTo)) {
      throw new Error(`Retention policy ${id} has invalid effectiveTo date`);
    }
    if (policy.effectiveTo !== undefined && policy.effectiveTo < policy.effectiveFrom) {
      throw new Error(`Retention policy ${id} effectiveTo precedes effectiveFrom`);
    }
    if (!Number.isInteger(policy.postSignOffRetentionDays) || policy.postSignOffRetentionDays < 0) {
      throw new Error(
        `Retention policy ${id} postSignOffRetentionDays must be a non-negative integer`,
      );
    }
    if (policy.preserveMappingAndReport !== true || policy.preserveAuditReceipt !== true) {
      throw new Error(
        `Retention policy ${id} must preserve mapping, report, and audit receipt`,
      );
    }
    if (
      policy.policyReviewStatus !== 'DRAFT_PENDING_LEGAL_REVIEW' &&
      policy.policyReviewStatus !== 'LEGAL_APPROVED'
    ) {
      throw new Error(`Retention policy ${id} has invalid policyReviewStatus`);
    }
    this.policies.push({
      order: this.nextPolicyOrder++,
      config: { ...policy, id, packKey },
    });
  }

  /**
   * Resolves the latest effective-dated policy for `(packKey, asOfDate)` sorted by
   * `effectiveFrom` descending (tie-broken by registration order descending).
   * Fails closed (`null`) if no policy matches or `asOfDate` is invalid.
   */
  resolvePolicy(packKey: string | undefined, asOfDate: Date): RetentionPolicyConfig | null {
    if (!isValidDateInstance(asOfDate)) {
      return null;
    }
    const targetDay = asOfDate.toISOString().slice(0, 10);
    const key = (packKey ?? 'default').trim() || 'default';

    const matches = this.policies.filter(({ config: p }) => {
      if (p.packKey !== key) return false;
      if (targetDay < p.effectiveFrom) return false;
      if (p.effectiveTo !== undefined && targetDay > p.effectiveTo) return false;
      return true;
    });

    if (matches.length === 0) {
      return null;
    }
    matches.sort((a, b) => {
      if (a.config.effectiveFrom !== b.config.effectiveFrom) {
        return b.config.effectiveFrom.localeCompare(a.config.effectiveFrom);
      }
      return b.order - a.order;
    });
    return { ...matches[0].config };
  }

  /** Pure UTC calculation of purge eligibility timestamp from cutover sign-off. */
  calculatePurgeEligibleAt(cutoverSignedOffAt: Date, retentionDays: number): Date {
    if (!isValidDateInstance(cutoverSignedOffAt)) {
      throw new Error('cutoverSignedOffAt must be a valid Date');
    }
    if (!Number.isInteger(retentionDays) || retentionDays < 0) {
      throw new Error('retentionDays must be a non-negative integer');
    }
    return new Date(cutoverSignedOffAt.getTime() + retentionDays * MS_PER_DAY);
  }

  /** Evaluates a single raw upload record fail-closed against tenant boundary, legal hold, review status, and retention window. */
  evaluateRecord(
    record: RawUploadRecord,
    tenantId: string,
    now = new Date(),
  ): RetentionEligibilityDecision {
    return this.evaluateWithPolicy(record, tenantId, now).decision;
  }

  /** Builds a tamper-evident SHA-256 audit receipt preserved after raw R2 object deletion. */
  buildAuditReceipt(
    record: RawUploadRecord,
    policy: RetentionPolicyConfig,
    purgedAt: Date,
  ): RawUploadPurgeAuditReceipt {
    if (!isValidDateInstance(record.cutoverSignedOffAt) || !record.cutoverSignOffRef?.trim()) {
      throw new Error('Cannot build purge audit receipt without cutover sign-off metadata');
    }
    if (!isValidDateInstance(purgedAt)) {
      throw new Error('purgedAt must be a valid Date');
    }
    const expectedKey = sourceKey(record.tenantId, record.uploadId);
    if (record.objectKey !== expectedKey) {
      throw new Error('Cannot build purge audit receipt for mismatched objectKey');
    }
    if (!record.fileSha256 || !SHA256_HEX_RE.test(record.fileSha256)) {
      throw new Error('Cannot build purge audit receipt with invalid fileSha256');
    }
    if (!Number.isSafeInteger(record.byteSize) || record.byteSize < 0) {
      throw new Error('Cannot build purge audit receipt with invalid byteSize');
    }
    const base: Omit<RawUploadPurgeAuditReceipt, 'receiptSha256'> = {
      receiptId: crypto
        .createHash('sha256')
        .update(`${record.tenantId}:${record.uploadId}:${purgedAt.toISOString()}`)
        .digest('hex')
        .slice(0, 32),
      tenantId: record.tenantId,
      uploadId: record.uploadId,
      objectKey: record.objectKey,
      fileSha256: record.fileSha256.toLowerCase(),
      byteSize: record.byteSize,
      cutoverSignedOffAt: record.cutoverSignedOffAt.toISOString(),
      cutoverSignOffRef: record.cutoverSignOffRef.trim(),
      purgedAt: purgedAt.toISOString(),
      policyId: policy.id,
      retentionDays: policy.postSignOffRetentionDays,
      mappingPreserved: true,
      reconciliationReportPreserved: true,
    };
    return {
      ...base,
      receiptSha256: computeReceiptDigest(base),
    };
  }

  /** Builds a tenant-scoped purge plan inside TenantScope without deleting any objects. */
  async planTenantPurge(tenantId: string, now = new Date()): Promise<RawUploadPurgePlan> {
    const safeTenantId = this.requireTenantId(tenantId);
    this.requireValidDate(now, 'now');
    const records = await this.tenantScope.run(safeTenantId, (manager) =>
      this.repository.listCandidates(safeTenantId, manager),
    );
    return this.buildPlanFromRecords(safeTenantId, records, now).plan;
  }

  /**
   * Executes a tenant-scoped batch purge of expired raw uploaded source objects.
   *
   * Ordering inside `TenantScope`:
   * 1. Persist tamper-evident SHA-256 audit receipt (verifies DB/RLS before delete).
   * 2. Mark raw object purged (acquires row lock / updates metadata in the same tx).
   * 3. Remove raw object from object storage; if removal fails the DB tx rolls back
   *    so no phantom purged receipt is committed and the record stays retryable.
   */
  async executeTenantPurge(
    tenantId: string,
    options?: { now?: Date; dryRun?: boolean; batchSize?: number },
  ): Promise<RawUploadPurgeBatchResult> {
    const safeTenantId = this.requireTenantId(tenantId);
    const now = options?.now ?? new Date();
    this.requireValidDate(now, 'now');
    const dryRun = options?.dryRun === true;
    const batchSize = options?.batchSize ?? 100;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new Error('batchSize must be a positive integer');
    }

    const records = await this.tenantScope.run(safeTenantId, (manager) =>
      this.repository.listCandidates(safeTenantId, manager),
    );

    const { plan, eligibleRecords } = this.buildPlanFromRecords(safeTenantId, records, now);
    const selected = eligibleRecords.slice(0, batchSize);

    if (dryRun) {
      return {
        tenantId: safeTenantId,
        evaluatedAt: now.toISOString(),
        dryRun: true,
        purgedCount: 0,
        skippedCount: plan.blocked.length + Math.max(0, eligibleRecords.length - selected.length),
        failedCount: 0,
        totalBytesReclaimed: 0,
        receipts: [],
        blocked: plan.blocked,
        failures: [],
      };
    }

    const receipts: RawUploadPurgeAuditReceipt[] = [];
    const failures: Array<{ uploadId: string; objectKey: string; error: string }> = [];
    let totalBytesReclaimed = 0;

    for (const item of selected) {
      const { record, policy } = item;
      try {
        // Re-verify exact tenant-scoped storage key and legal approval immediately before delete.
        const expectedKey = sourceKey(safeTenantId, record.uploadId);
        if (record.tenantId !== safeTenantId || record.objectKey !== expectedKey) {
          throw new Error('Cross-tenant or invalid object key blocked before delete');
        }
        if (policy.policyReviewStatus !== 'LEGAL_APPROVED') {
          throw new Error('Retention policy pending legal review cannot delete objects');
        }
        const receipt = this.buildAuditReceipt(record, policy, now);
        await this.tenantScope.run(safeTenantId, async (manager) => {
          await this.repository.saveAuditReceipt(safeTenantId, receipt, manager);
          await this.repository.markRawObjectPurged(
            safeTenantId,
            record.uploadId,
            now,
            receipt.receiptSha256,
            manager,
          );
          await this.storage.remove(expectedKey);
        });
        receipts.push(receipt);
        totalBytesReclaimed += record.byteSize;
      } catch (err) {
        failures.push({
          uploadId: record.uploadId,
          objectKey: record.objectKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      tenantId: safeTenantId,
      evaluatedAt: now.toISOString(),
      dryRun: false,
      purgedCount: receipts.length,
      skippedCount: plan.blocked.length + Math.max(0, eligibleRecords.length - selected.length),
      failedCount: failures.length,
      totalBytesReclaimed,
      receipts,
      blocked: plan.blocked,
      failures,
    };
  }

  private evaluateWithPolicy(
    record: RawUploadRecord,
    tenantId: string,
    now: Date,
  ): { decision: RetentionEligibilityDecision; policy: RetentionPolicyConfig | null } {
    this.requireValidDate(now, 'now');
    const base = {
      uploadId: record.uploadId,
      tenantId: record.tenantId,
      objectKey: record.objectKey,
    };
    const deny = (
      reason: RetentionDecisionReason,
      extra?: Partial<Pick<RetentionEligibilityDecision, 'purgeEligibleAt' | 'daysRemaining' | 'policyId' | 'retentionDays'>>,
    ) => ({
      decision: {
        ...base,
        eligible: false,
        reason,
        purgeEligibleAt: extra?.purgeEligibleAt ?? null,
        daysRemaining: extra?.daysRemaining ?? null,
        policyId: extra?.policyId ?? null,
        retentionDays: extra?.retentionDays ?? null,
      },
      policy: null,
    });

    // 1. Strict tenant and object-key boundary verification (prevents cross-tenant or traversal delete).
    let expectedKey: string;
    try {
      expectedKey = sourceKey(tenantId, record.uploadId);
    } catch {
      return deny('KEY_TENANT_MISMATCH');
    }
    if (!UUID_RE.test(tenantId) || record.tenantId !== tenantId || record.objectKey !== expectedKey) {
      return deny('KEY_TENANT_MISMATCH');
    }

    // 2. Already purged.
    if (record.alreadyPurgedAt) {
      return deny('ALREADY_PURGED');
    }

    // 3. Legal-hold override (fail closed on true, null, undefined, or non-boolean).
    if (record.legalHold === true) {
      return deny('LEGAL_HOLD');
    }
    if (record.legalHold !== false) {
      return deny('LEGAL_HOLD_UNKNOWN');
    }

    // 4. Cutover sign-off must be completed with a valid timestamp and reference.
    if (!isValidDateInstance(record.cutoverSignedOffAt) || !record.cutoverSignOffRef?.trim()) {
      return deny('NO_CUTOVER_SIGNOFF');
    }

    // 5. R32 rule: mapping metadata and reconciliation report must be durably preserved first.
    if (record.mappingPreserved !== true) {
      return deny('MAPPING_NOT_PRESERVED');
    }
    if (record.reconciliationReportPreserved !== true) {
      return deny('REPORT_NOT_PRESERVED');
    }

    // 6. Source SHA-256 digest and byte size must be valid so the audit receipt is verifiable.
    if (!record.fileSha256 || !SHA256_HEX_RE.test(record.fileSha256)) {
      return deny('INVALID_SHA256');
    }
    if (!Number.isSafeInteger(record.byteSize) || record.byteSize < 0) {
      return deny('INVALID_BYTE_SIZE');
    }

    // 7. Resolve effective-dated policy as of cutover sign-off date.
    const policy = this.resolvePolicy(record.packKey, record.cutoverSignedOffAt);
    if (!policy) {
      return deny('POLICY_MISSING');
    }
    if (
      !Number.isInteger(policy.postSignOffRetentionDays) ||
      policy.postSignOffRetentionDays < 0 ||
      policy.preserveMappingAndReport !== true ||
      policy.preserveAuditReceipt !== true
    ) {
      return deny('POLICY_INVALID', {
        policyId: policy.id,
        retentionDays: policy.postSignOffRetentionDays,
      });
    }

    // 8. Compute retention eligibility date and remaining grace window.
    const eligibleAt = this.calculatePurgeEligibleAt(
      record.cutoverSignedOffAt,
      policy.postSignOffRetentionDays,
    );
    const remainingMs = eligibleAt.getTime() - now.getTime();
    const policyMeta = {
      purgeEligibleAt: eligibleAt.toISOString(),
      policyId: policy.id,
      retentionDays: policy.postSignOffRetentionDays,
    };

    if (remainingMs > 0) {
      return deny('GRACE_WINDOW_ACTIVE', {
        ...policyMeta,
        daysRemaining: Math.ceil(remainingMs / MS_PER_DAY),
      });
    }

    // 9. Fail closed on legal review status before authorizing destructive deletion (#1155).
    if (policy.policyReviewStatus !== 'LEGAL_APPROVED') {
      return deny('POLICY_PENDING_LEGAL_REVIEW', {
        ...policyMeta,
        daysRemaining: 0,
      });
    }

    return {
      decision: {
        ...base,
        eligible: true,
        reason: 'ELIGIBLE',
        ...policyMeta,
        daysRemaining: 0,
      },
      policy,
    };
  }

  private buildPlanFromRecords(
    tenantId: string,
    records: RawUploadRecord[],
    now: Date,
  ): {
    plan: RawUploadPurgePlan;
    eligibleRecords: Array<{ record: RawUploadRecord; policy: RetentionPolicyConfig }>;
  } {
    const eligible: RetentionEligibilityDecision[] = [];
    const blocked: RetentionEligibilityDecision[] = [];
    const eligibleRecords: Array<{ record: RawUploadRecord; policy: RetentionPolicyConfig }> = [];
    let totalBytesToReclaim = 0;

    for (const record of records) {
      const { decision, policy } = this.evaluateWithPolicy(record, tenantId, now);
      if (decision.eligible && policy) {
        eligible.push(decision);
        eligibleRecords.push({ record, policy });
        totalBytesToReclaim += record.byteSize;
      } else {
        blocked.push(decision);
      }
    }

    return {
      plan: {
        tenantId,
        evaluatedAt: now.toISOString(),
        eligible,
        blocked,
        totalBytesToReclaim,
      },
      eligibleRecords,
    };
  }

  private requireTenantId(tenantId: string): string {
    const trimmed = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!UUID_RE.test(trimmed)) {
      throw new Error('RawUploadRetentionService requires a valid UUID tenantId');
    }
    return trimmed;
  }

  private requireValidDate(value: Date, label: string): void {
    if (!isValidDateInstance(value)) {
      throw new Error(`${label} must be a valid Date`);
    }
  }
}
