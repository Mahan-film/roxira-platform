import { sourceKey } from '../bulk/storage/object-store';
import {
  DEFAULT_RAW_UPLOAD_RETENTION_POLICY,
  MS_PER_DAY,
  RawObjectStoragePort,
  RawUploadPurgeAuditReceipt,
  RawUploadRecord,
  RawUploadRetentionRepositoryPort,
  RawUploadRetentionService,
  RetentionPolicyConfig,
  TenantScopePort,
  verifyAuditReceipt,
} from './raw-upload-retention.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const UPLOAD_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UPLOAD_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UPLOAD_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VALID_SHA = 'a'.repeat(64);
const SIGNOFF_DATE = new Date('2026-06-01T12:00:00.000Z');
const AFTER_30_DAYS = new Date(SIGNOFF_DATE.getTime() + 30 * MS_PER_DAY);

const APPROVED_DEFAULT_POLICY: RetentionPolicyConfig = {
  ...DEFAULT_RAW_UPLOAD_RETENTION_POLICY,
  id: 'raw-upload-default-2026-01-approved',
  policyReviewStatus: 'LEGAL_APPROVED',
};

function makeRecord(overrides: Partial<RawUploadRecord> = {}): RawUploadRecord {
  const tenantId = overrides.tenantId ?? TENANT_A;
  const uploadId = overrides.uploadId ?? UPLOAD_1;
  return {
    uploadId,
    tenantId,
    objectKey: overrides.objectKey ?? sourceKey(tenantId, uploadId),
    fileSha256: VALID_SHA,
    byteSize: 4096,
    cutoverSignedOffAt: SIGNOFF_DATE,
    cutoverSignOffRef: 'CUTOVER-SIGN-2026-001',
    legalHold: false,
    mappingPreserved: true,
    reconciliationReportPreserved: true,
    alreadyPurgedAt: null,
    packKey: 'default',
    ...overrides,
  };
}

describe('RawUploadRetentionService (Issue #1155 / R32)', () => {
  let tenantScope: jest.Mocked<TenantScopePort>;
  let repository: jest.Mocked<RawUploadRetentionRepositoryPort>;
  let storage: jest.Mocked<RawObjectStoragePort>;
  let service: RawUploadRetentionService;
  const mockManager = { tx: 'scoped' };

  beforeEach(() => {
    tenantScope = {
      run: jest.fn(async <T>(_tenantId: string, fn: (manager: unknown) => Promise<T>) =>
        fn(mockManager),
      ) as TenantScopePort['run'],
    } as jest.Mocked<TenantScopePort>;
    repository = {
      listCandidates: jest.fn().mockResolvedValue([]),
      saveAuditReceipt: jest.fn().mockResolvedValue(undefined),
      markRawObjectPurged: jest.fn().mockResolvedValue(undefined),
    };
    storage = {
      remove: jest.fn().mockResolvedValue(undefined),
    };
    service = new RawUploadRetentionService(tenantScope, repository, storage, [
      APPROVED_DEFAULT_POLICY,
    ]);
  });

  describe('effective-dated policy resolution', () => {
    it('seeds the default 30-day draft policy pending legal review and blocks deletion until approved', async () => {
      const defaultService = new RawUploadRetentionService(tenantScope, repository, storage);
      const policy = defaultService.resolvePolicy('default', SIGNOFF_DATE);
      expect(policy).toEqual(DEFAULT_RAW_UPLOAD_RETENTION_POLICY);
      expect(policy?.postSignOffRetentionDays).toBe(30);
      expect(policy?.policyReviewStatus).toBe('DRAFT_PENDING_LEGAL_REVIEW');

      const decision = defaultService.evaluateRecord(makeRecord(), TENANT_A, AFTER_30_DAYS);
      expect(decision).toMatchObject({
        eligible: false,
        reason: 'POLICY_PENDING_LEGAL_REVIEW',
        purgeEligibleAt: AFTER_30_DAYS.toISOString(),
        daysRemaining: 0,
        policyId: DEFAULT_RAW_UPLOAD_RETENTION_POLICY.id,
        retentionDays: 30,
      });

      repository.listCandidates.mockResolvedValue([makeRecord()]);
      const result = await defaultService.executeTenantPurge(TENANT_A, { now: AFTER_30_DAYS });
      expect(result.purgedCount).toBe(0);
      expect(result.skippedCount).toBe(1);
      expect(storage.remove).not.toHaveBeenCalled();
    });

    it('resolves the newest effectiveFrom policy deterministically regardless of registration order', () => {
      const svc = new RawUploadRetentionService(tenantScope, repository, storage, []);
      svc.registerPolicy({
        id: 'pack-eu-2026-h2',
        packKey: 'eu_generic',
        effectiveFrom: '2026-07-01',
        postSignOffRetentionDays: 60,
        preserveMappingAndReport: true,
        preserveAuditReceipt: true,
        policyReviewStatus: 'LEGAL_APPROVED',
      });
      svc.registerPolicy({
        id: 'pack-eu-2026-h1',
        packKey: 'eu_generic',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-12-31',
        postSignOffRetentionDays: 45,
        preserveMappingAndReport: true,
        preserveAuditReceipt: true,
        policyReviewStatus: 'LEGAL_APPROVED',
      });

      expect(svc.resolvePolicy('eu_generic', new Date('2026-06-01T00:00:00Z'))?.id).toBe(
        'pack-eu-2026-h1',
      );
      expect(svc.resolvePolicy('eu_generic', new Date('2026-07-01T00:00:00Z'))?.id).toBe(
        'pack-eu-2026-h2',
      );
      expect(svc.resolvePolicy('eu_generic', new Date('2025-12-31T23:59:59Z'))).toBeNull();
      expect(svc.resolvePolicy('unknown_pack', SIGNOFF_DATE)).toBeNull();
    });

    it('rejects invalid policy registration including impossible calendar dates and duplicate ids', () => {
      expect(() =>
        service.registerPolicy({
          ...APPROVED_DEFAULT_POLICY,
          id: 'bad-days',
          postSignOffRetentionDays: -1,
        }),
      ).toThrow(/non-negative integer/);

      expect(() =>
        service.registerPolicy({
          ...APPROVED_DEFAULT_POLICY,
          id: 'bad-calendar-date',
          effectiveFrom: '2026-02-31',
        }),
      ).toThrow(/invalid effectiveFrom/);

      expect(() =>
        service.registerPolicy({
          ...APPROVED_DEFAULT_POLICY,
          id: 'bad-dates',
          effectiveFrom: '2026-06-01',
          effectiveTo: '2026-05-01',
        }),
      ).toThrow(/precedes/);

      expect(() =>
        service.registerPolicy({
          ...APPROVED_DEFAULT_POLICY,
          id: 'no-mapping-keep',
          preserveMappingAndReport: false as never,
        }),
      ).toThrow(/must preserve/);

      expect(() =>
        service.registerPolicy({
          ...APPROVED_DEFAULT_POLICY,
        }),
      ).toThrow(/already registered/);
    });
  });

  describe('retention calculator and fail-closed eligibility rules', () => {
    it('blocks purge 1ms before 30-day boundary and allows purge at exact boundary', () => {
      const record = makeRecord();
      const justBefore = new Date(AFTER_30_DAYS.getTime() - 1);
      const blocked = service.evaluateRecord(record, TENANT_A, justBefore);
      expect(blocked).toMatchObject({
        eligible: false,
        reason: 'GRACE_WINDOW_ACTIVE',
        daysRemaining: 1,
        purgeEligibleAt: AFTER_30_DAYS.toISOString(),
      });

      const atBoundary = service.evaluateRecord(record, TENANT_A, AFTER_30_DAYS);
      expect(atBoundary).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
        daysRemaining: 0,
        purgeEligibleAt: AFTER_30_DAYS.toISOString(),
      });
    });

    it('blocks purge fail-closed when legalHold is true, null, or undefined', () => {
      expect(
        service.evaluateRecord(
          makeRecord({ legalHold: true, legalHoldReason: 'Audit dispute' }),
          TENANT_A,
          AFTER_30_DAYS,
        ),
      ).toMatchObject({ eligible: false, reason: 'LEGAL_HOLD' });

      expect(
        service.evaluateRecord(makeRecord({ legalHold: null }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'LEGAL_HOLD_UNKNOWN' });

      expect(
        service.evaluateRecord(makeRecord({ legalHold: undefined }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'LEGAL_HOLD_UNKNOWN' });
    });

    it('blocks purge when cutover sign-off or sign-off reference is missing', () => {
      expect(
        service.evaluateRecord(makeRecord({ cutoverSignedOffAt: null }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'NO_CUTOVER_SIGNOFF' });

      expect(
        service.evaluateRecord(makeRecord({ cutoverSignOffRef: '   ' }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'NO_CUTOVER_SIGNOFF' });
    });

    it('blocks purge unless mapping and reconciliation report are both preserved', () => {
      expect(
        service.evaluateRecord(makeRecord({ mappingPreserved: false }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'MAPPING_NOT_PRESERVED' });

      expect(
        service.evaluateRecord(
          makeRecord({ reconciliationReportPreserved: false }),
          TENANT_A,
          AFTER_30_DAYS,
        ),
      ).toMatchObject({ eligible: false, reason: 'REPORT_NOT_PRESERVED' });
    });

    it('blocks purge on invalid SHA-256, negative byteSize, or already-purged records', () => {
      expect(
        service.evaluateRecord(makeRecord({ fileSha256: 'not-a-sha' }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'INVALID_SHA256' });

      expect(
        service.evaluateRecord(makeRecord({ byteSize: -1 }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'INVALID_BYTE_SIZE' });

      expect(
        service.evaluateRecord(
          makeRecord({ alreadyPurgedAt: new Date('2026-07-02T00:00:00Z') }),
          TENANT_A,
          AFTER_30_DAYS,
        ),
      ).toMatchObject({ eligible: false, reason: 'ALREADY_PURGED' });
    });

    it('blocks cross-tenant records and tampered object keys fail-closed', () => {
      expect(
        service.evaluateRecord(makeRecord({ tenantId: TENANT_B }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'KEY_TENANT_MISMATCH' });

      expect(
        service.evaluateRecord(
          makeRecord({ objectKey: sourceKey(TENANT_B, UPLOAD_1) }),
          TENANT_A,
          AFTER_30_DAYS,
        ),
      ).toMatchObject({ eligible: false, reason: 'KEY_TENANT_MISMATCH' });

      expect(
        service.evaluateRecord(
          makeRecord({ objectKey: `tenants/${TENANT_A}/imports/../other/source` }),
          TENANT_A,
          AFTER_30_DAYS,
        ),
      ).toMatchObject({ eligible: false, reason: 'KEY_TENANT_MISMATCH' });
    });

    it('blocks purge fail-closed when no effective-dated policy covers the sign-off date', () => {
      expect(
        service.evaluateRecord(makeRecord({ packKey: 'missing_pack' }), TENANT_A, AFTER_30_DAYS),
      ).toMatchObject({ eligible: false, reason: 'POLICY_MISSING' });
    });
  });

  describe('SHA-256 audit receipt tamper detection', () => {
    it('creates verifiable SHA-256 audit receipt and rejects any tampered field', () => {
      const record = makeRecord({ fileSha256: VALID_SHA.toUpperCase() });
      const receipt = service.buildAuditReceipt(record, APPROVED_DEFAULT_POLICY, AFTER_30_DAYS);

      expect(receipt.fileSha256).toBe(VALID_SHA);
      expect(receipt.mappingPreserved).toBe(true);
      expect(receipt.reconciliationReportPreserved).toBe(true);
      expect(verifyAuditReceipt(receipt)).toBe(true);

      const tampered: RawUploadPurgeAuditReceipt = { ...receipt, byteSize: 9999 };
      expect(verifyAuditReceipt(tampered)).toBe(false);
      expect(verifyAuditReceipt({ ...receipt, receiptSha256: 'bad' })).toBe(false);
    });

    it('rejects building receipt for mismatched objectKey', () => {
      expect(() =>
        service.buildAuditReceipt(
          makeRecord({ objectKey: sourceKey(TENANT_B, UPLOAD_1) }),
          APPROVED_DEFAULT_POLICY,
          AFTER_30_DAYS,
        ),
      ).toThrow(/mismatched objectKey/);
    });
  });

  describe('TenantScope batch-purge planner and executor', () => {
    it('fails closed on invalid UUID tenantId, invalid now date, or invalid batchSize', async () => {
      await expect(service.planTenantPurge('   ', AFTER_30_DAYS)).rejects.toThrow(/valid UUID/);
      await expect(service.planTenantPurge('not-a-uuid', AFTER_30_DAYS)).rejects.toThrow(
        /valid UUID/,
      );
      await expect(
        service.planTenantPurge(TENANT_A, new Date('invalid')),
      ).rejects.toThrow(/valid Date/);
      await expect(service.executeTenantPurge(TENANT_A, { batchSize: 0 })).rejects.toThrow(
        /positive integer/,
      );
      expect(tenantScope.run).not.toHaveBeenCalled();
    });

    it('plans eligible vs blocked uploads strictly inside TenantScope', async () => {
      repository.listCandidates.mockResolvedValue([
        makeRecord({ uploadId: UPLOAD_1, byteSize: 1000 }),
        makeRecord({ uploadId: UPLOAD_2, byteSize: 2000, legalHold: true }),
        makeRecord({
          uploadId: UPLOAD_3,
          byteSize: 3000,
          cutoverSignedOffAt: new Date(SIGNOFF_DATE.getTime() + 5 * MS_PER_DAY),
        }),
      ]);

      const plan = await service.planTenantPurge(TENANT_A, AFTER_30_DAYS);
      expect(tenantScope.run).toHaveBeenCalledWith(TENANT_A, expect.any(Function));
      expect(repository.listCandidates).toHaveBeenCalledWith(TENANT_A, mockManager);
      expect(plan.eligible).toHaveLength(1);
      expect(plan.eligible[0].uploadId).toBe(UPLOAD_1);
      expect(plan.blocked).toHaveLength(2);
      expect(plan.totalBytesToReclaim).toBe(1000);
    });

    it('dryRun performs zero deletions and zero receipt writes', async () => {
      repository.listCandidates.mockResolvedValue([makeRecord({ uploadId: UPLOAD_1 })]);

      const result = await service.executeTenantPurge(TENANT_A, {
        now: AFTER_30_DAYS,
        dryRun: true,
      });

      expect(result.dryRun).toBe(true);
      expect(result.purgedCount).toBe(0);
      expect(storage.remove).not.toHaveBeenCalled();
      expect(repository.saveAuditReceipt).not.toHaveBeenCalled();
      expect(repository.markRawObjectPurged).not.toHaveBeenCalled();
    });

    it('persists receipt and purge mark inside TenantScope before removing raw object, and isolates failures', async () => {
      const callOrder: string[] = [];
      repository.listCandidates.mockResolvedValue([
        makeRecord({ uploadId: UPLOAD_1, byteSize: 1500 }),
        makeRecord({ uploadId: UPLOAD_2, byteSize: 2500 }),
        makeRecord({ uploadId: UPLOAD_3, byteSize: 5000, legalHold: true }),
      ]);
      repository.saveAuditReceipt.mockImplementation(async (_tenant, receipt) => {
        callOrder.push(`saveReceipt:${receipt.uploadId}`);
      });
      repository.markRawObjectPurged.mockImplementation(async (_tenant, uploadId) => {
        callOrder.push(`markPurged:${uploadId}`);
      });
      storage.remove.mockImplementation(async (key) => {
        callOrder.push(`remove:${key}`);
        if (key === sourceKey(TENANT_A, UPLOAD_2)) {
          throw new Error('R2 temporary outage');
        }
      });

      const result = await service.executeTenantPurge(TENANT_A, { now: AFTER_30_DAYS });

      expect(callOrder.slice(0, 3)).toEqual([
        `saveReceipt:${UPLOAD_1}`,
        `markPurged:${UPLOAD_1}`,
        `remove:${sourceKey(TENANT_A, UPLOAD_1)}`,
      ]);
      expect(result.purgedCount).toBe(1);
      expect(result.failedCount).toBe(1);
      expect(result.skippedCount).toBe(1);
      expect(result.totalBytesReclaimed).toBe(1500);
      expect(result.receipts).toHaveLength(1);
      expect(verifyAuditReceipt(result.receipts[0])).toBe(true);

      expect(storage.remove).not.toHaveBeenCalledWith(sourceKey(TENANT_A, UPLOAD_3));
      expect(result.failures).toEqual([
        {
          uploadId: UPLOAD_2,
          objectKey: sourceKey(TENANT_A, UPLOAD_2),
          error: 'R2 temporary outage',
        },
      ]);
    });

    it('never deletes raw object if saving the audit receipt fails', async () => {
      repository.listCandidates.mockResolvedValue([makeRecord({ uploadId: UPLOAD_1 })]);
      repository.saveAuditReceipt.mockRejectedValue(new Error('DB write rejected'));

      const result = await service.executeTenantPurge(TENANT_A, { now: AFTER_30_DAYS });

      expect(result.purgedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(repository.markRawObjectPurged).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
      expect(result.failures[0].error).toBe('DB write rejected');
    });

    it('honors batchSize limit and counts deferred eligible uploads as skipped', async () => {
      repository.listCandidates.mockResolvedValue([
        makeRecord({ uploadId: UPLOAD_1, byteSize: 100 }),
        makeRecord({ uploadId: UPLOAD_2, byteSize: 200 }),
      ]);

      const result = await service.executeTenantPurge(TENANT_A, {
        now: AFTER_30_DAYS,
        batchSize: 1,
      });

      expect(result.purgedCount).toBe(1);
      expect(result.skippedCount).toBe(1);
      expect(storage.remove).toHaveBeenCalledTimes(1);
    });
  });
});
