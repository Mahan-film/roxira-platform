import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TenantScope } from '../../access/services/tenant-scope';
import {
  DEFAULT_SERIES_PREFIXES,
  ENTITY_DOCUMENT_CLASSES,
  EntityDocumentCounterPort,
  EntitySequenceKey,
  ExistingSequenceAssignment,
  NormalizedEntitySequenceKey,
  SequenceAuditEntry,
  SequenceIdempotencyRecord,
} from './entity-document-sequencer.types';
import {
  assertBalancedMinorLines,
  assertStrictIsoDate,
  EntityDocumentSequencerService,
  formatStatutoryDocumentNumber,
  normalizeSequenceKey,
} from './entity-document-sequencer.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

interface TxFrame {
  id: number;
  tenantId: string;
  active: boolean;
  lockedKeys: Set<string>;
  counterSnapshots: Map<string, bigint>;
  idempotencySnapshots: Map<string, ExistingSequenceAssignment | null>;
}

/**
 * Transactional in-memory harness modelling PostgreSQL row-level locks
 * (`FOR UPDATE`), `TenantScope.within(tenantId, manager, ...)`, and atomic
 * commit/rollback of both counters and idempotency receipts.
 */
class TransactionalCounterHarness {
  readonly counters = new Map<string, bigint>();
  readonly idempotency = new Map<string, ExistingSequenceAssignment>();
  readonly scopeCalls: Array<{ tenantId: string; reusedManager: boolean }> = [];
  readonly callOrder: string[] = [];

  private nextTxId = 1;
  private readonly lockQueues = new Map<string, Promise<void>>();
  private readonly managerToFrame = new WeakMap<EntityManager, TxFrame>();

  private async acquireMutex(lockName: string): Promise<() => void> {
    const previous = this.lockQueues.get(lockName) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.lockQueues.set(lockName, chained);
    await previous;
    return () => {
      release();
      if (this.lockQueues.get(lockName) === chained) {
        this.lockQueues.delete(lockName);
      }
    };
  }

  private async lockForTx(frame: TxFrame, lockName: string): Promise<void> {
    if (frame.lockedKeys.has(lockName)) return;
    const release = await this.acquireMutex(lockName);
    frame.lockedKeys.add(lockName);
    const releasers =
      (frame as TxFrame & { releasers?: Array<() => void> }).releasers ?? [];
    releasers.push(release);
    (frame as TxFrame & { releasers?: Array<() => void> }).releasers = releasers;
  }

  private releaseAll(frame: TxFrame): void {
    const releasers =
      (frame as TxFrame & { releasers?: Array<() => void> }).releasers ?? [];
    for (let i = releasers.length - 1; i >= 0; i -= 1) {
      releasers[i]();
    }
    releasers.length = 0;
    frame.lockedKeys.clear();
  }

  private rollbackFrame(frame: TxFrame): void {
    for (const [key, prev] of frame.counterSnapshots.entries()) {
      this.counters.set(key, prev);
    }
    for (const [key, prev] of frame.idempotencySnapshots.entries()) {
      if (prev === null) {
        this.idempotency.delete(key);
      } else {
        this.idempotency.set(key, prev);
      }
    }
  }

  private getFrame(manager: EntityManager): TxFrame {
    const frame = this.managerToFrame.get(manager);
    if (!frame || !frame.active) {
      throw new Error('Expected active transaction frame from TenantScope');
    }
    return frame;
  }

  readonly scope: TenantScope = {
    within: async <T>(
      tenantId: string,
      manager: EntityManager | undefined,
      fn: (tx: EntityManager) => Promise<T>,
    ): Promise<T> => {
      this.scopeCalls.push({ tenantId, reusedManager: Boolean(manager) });
      if (manager) {
        const existing = this.getFrame(manager);
        if (existing.tenantId !== tenantId) {
          throw new Error(
            `Cross-tenant manager mismatch: ${existing.tenantId} vs ${tenantId}`,
          );
        }
        return fn(manager);
      }

      const txManager = {} as EntityManager;
      const frame: TxFrame = {
        id: this.nextTxId++,
        tenantId,
        active: true,
        lockedKeys: new Set(),
        counterSnapshots: new Map(),
        idempotencySnapshots: new Map(),
      };
      this.managerToFrame.set(txManager, frame);
      try {
        const result = await fn(txManager);
        return result;
      } catch (err) {
        this.rollbackFrame(frame);
        throw err;
      } finally {
        frame.active = false;
        this.releaseAll(frame);
      }
    },
  } as unknown as TenantScope;

  readonly port: EntityDocumentCounterPort = {
    acquireIdempotencyLock: async (
      manager: EntityManager,
      key: NormalizedEntitySequenceKey,
      idempotencyKey: string,
    ): Promise<void> => {
      this.callOrder.push('acquireIdempotencyLock');
      const frame = this.getFrame(manager);
      await this.lockForTx(frame, `idem:${key.seriesId}:${idempotencyKey}`);
    },

    findByIdempotencyKey: async (
      manager: EntityManager,
      key: NormalizedEntitySequenceKey,
      idempotencyKey: string,
    ): Promise<ExistingSequenceAssignment | null> => {
      this.callOrder.push('findByIdempotencyKey');
      this.getFrame(manager);
      return this.idempotency.get(`${key.seriesId}:${idempotencyKey}`) ?? null;
    },

    lockAndIncrement: async (
      manager: EntityManager,
      key: NormalizedEntitySequenceKey,
    ): Promise<bigint> => {
      this.callOrder.push('lockAndIncrement');
      const frame = this.getFrame(manager);
      await this.lockForTx(frame, `ctr:${key.seriesId}`);
      if (!frame.counterSnapshots.has(key.seriesId)) {
        frame.counterSnapshots.set(
          key.seriesId,
          this.counters.get(key.seriesId) ?? 0n,
        );
      }
      // Yield a microtask to stress real concurrent interleaving while locked.
      await Promise.resolve();
      const next = (this.counters.get(key.seriesId) ?? 0n) + 1n;
      this.counters.set(key.seriesId, next);
      return next;
    },

    recordIdempotency: async (
      manager: EntityManager,
      record: SequenceIdempotencyRecord,
    ): Promise<void> => {
      this.callOrder.push('recordIdempotency');
      const frame = this.getFrame(manager);
      const mapKey = `${record.key.seriesId}:${record.idempotencyKey}`;
      if (!frame.idempotencySnapshots.has(mapKey)) {
        frame.idempotencySnapshots.set(
          mapKey,
          this.idempotency.get(mapKey) ?? null,
        );
      }
      this.idempotency.set(mapKey, {
        sequenceNumber: record.sequenceNumber,
        documentNumber: record.documentNumber,
        documentDate: record.documentDate,
        requestFingerprint: record.requestFingerprint,
      });
    },
  };

  makeService(): EntityDocumentSequencerService {
    return new EntityDocumentSequencerService(this.scope, this.port);
  }
}

function makeKey(overrides: Partial<EntitySequenceKey> = {}): EntitySequenceKey {
  return {
    tenantId: TENANT_A,
    companyId: 'COMP-A',
    branchCode: 'HQ',
    fiscalYear: 2026,
    documentClass: 'SALES_INVOICE',
    ...overrides,
  };
}

describe('EntityDocumentSequencerService (Universal Late-Assignment Gapless Numbering)', () => {
  it('supports all 9 statutory document classes with deterministic default prefixes', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();

    expect(ENTITY_DOCUMENT_CLASSES).toEqual([
      'JOURNAL_VOUCHER',
      'SALES_INVOICE',
      'PURCHASE_INVOICE',
      'CREDIT_NOTE',
      'DEBIT_NOTE',
      'PAYMENT_RECEIPT',
      'GOODS_RECEIPT',
      'PAYROLL_RUN',
      'FIXED_ASSET_DISPOSAL',
    ]);

    for (const documentClass of ENTITY_DOCUMENT_CLASSES) {
      const allocated = await service.assignNextNumber(undefined, {
        key: makeKey({ documentClass }),
        documentDate: '2026-04-01',
      });
      const expectedPrefix = DEFAULT_SERIES_PREFIXES[documentClass];
      expect(allocated.sequenceNumber).toBe(1n);
      expect(allocated.documentNumber).toBe(`${expectedPrefix}-2026-000001`);
      expect(allocated.reused).toBe(false);
    }
  });

  it('enforces late-assignment ordering before acquiring counter row lock', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();

    await service.assignNextNumber(undefined, {
      key: makeKey(),
      documentDate: '2026-04-10',
      idempotencyKey: 'idem-001',
      requestFingerprint: 'sha256:abc',
      balanceLines: [
        { accountCode: '1100', debitMinor: 250000n, creditMinor: 0n },
        { accountCode: '4100', debitMinor: 0n, creditMinor: 250000n },
      ],
      preCommitValidate: async () => {
        harness.callOrder.push('preCommitValidate');
      },
    });

    expect(harness.callOrder).toEqual([
      'preCommitValidate',
      'acquireIdempotencyLock',
      'findByIdempotencyKey',
      'lockAndIncrement',
      'recordIdempotency',
    ]);
  });

  it('never burns a sequence number when pre-commit validation or bigint balance check fails', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();
    const lockSpy = jest.spyOn(harness.port, 'lockAndIncrement');

    // Failing domain validation hook
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-04-11',
        preCommitValidate: async () => {
          throw new BadRequestException('Customer credit limit exceeded');
        },
      }),
    ).rejects.toThrow('Customer credit limit exceeded');

    // Unbalanced bigint lines
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-04-11',
        balanceLines: [
          { accountCode: '1100', debitMinor: 1000n, creditMinor: 0n },
          { accountCode: '4100', debitMinor: 0n, creditMinor: 999n },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Zero total rejected by default
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-04-11',
        balanceLines: [{ accountCode: '1100', debitMinor: 0n, creditMinor: 0n }],
      }),
    ).rejects.toThrow(BadRequestException);

    // Negative minor amount rejected
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-04-11',
        balanceLines: [
          { accountCode: '1100', debitMinor: -10n, creditMinor: 0n },
          { accountCode: '4100', debitMinor: 0n, creditMinor: -10n },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Both debit and credit > 0 on single line rejected
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-04-11',
        balanceLines: [{ accountCode: '1100', debitMinor: 50n, creditMinor: 50n }],
      }),
    ).rejects.toThrow(BadRequestException);

    // Non-bigint runtime input rejected fail-closed
    expect(() =>
      assertBalancedMinorLines([
        { debitMinor: 100 as unknown as bigint, creditMinor: 0n },
        { debitMinor: 0n, creditMinor: 100n },
      ]),
    ).toThrow(BadRequestException);

    expect(lockSpy).not.toHaveBeenCalled();

    const firstValid = await service.assignNextNumber(undefined, {
      key: makeKey(),
      documentDate: '2026-04-11',
      balanceLines: [
        { accountCode: '1100', debitMinor: 1000n, creditMinor: 0n },
        { accountCode: '4100', debitMinor: 0n, creditMinor: 1000n },
      ],
    });
    expect(firstValid.sequenceNumber).toBe(1n);
    expect(firstValid.documentNumber).toBe('SI-2026-000001');
  });

  it('rolls back counter increment with zero gap when persistence fails inside assignAndPersist', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();
    const key = makeKey({ documentClass: 'JOURNAL_VOUCHER' });

    const doc1 = await service.assignAndPersist(
      undefined,
      { key, documentDate: '2026-05-01' },
      async (_tx, allocated) => ({ id: 'doc-1', number: allocated.documentNumber }),
    );
    expect(doc1.allocated.sequenceNumber).toBe(1n);

    // Fails during persist -> counter must roll back from 2n back to 1n.
    await expect(
      service.assignAndPersist(
        undefined,
        { key, documentDate: '2026-05-02' },
        async () => {
          throw new Error('Constraint violation while inserting voucher row');
        },
      ),
    ).rejects.toThrow('Constraint violation while inserting voucher row');

    // Fails pre-commit validation -> counter lock never even acquired.
    await expect(
      service.assignAndPersist(
        undefined,
        {
          key,
          documentDate: '2026-05-02',
          preCommitValidate: () => {
            throw new BadRequestException('Closed period');
          },
        },
        async () => ({ id: 'never' }),
      ),
    ).rejects.toThrow('Closed period');

    const doc2 = await service.assignAndPersist(
      undefined,
      { key, documentDate: '2026-05-03' },
      async (_tx, allocated) => ({ id: 'doc-2', number: allocated.documentNumber }),
    );
    expect(doc2.allocated.sequenceNumber).toBe(2n);
    expect(doc2.allocated.documentNumber).toBe('JV-2026-000002');
  });

  it('assigns contiguous 1..50 under 50 concurrent allocations on the same series', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();
    const key = makeKey({ documentClass: 'PAYMENT_RECEIPT', seriesPrefix: 'RCP' });

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        service.assignNextNumber(undefined, {
          key,
          documentDate: '2026-06-01',
        }),
      ),
    );

    const seqs = results
      .map((r) => r.sequenceNumber)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(seqs).toHaveLength(50);
    expect(seqs[0]).toBe(1n);
    expect(seqs[49]).toBe(50n);

    const report = service.verifyGaplessContinuity(
      results.map((r) => ({
        key: r.key,
        sequenceNumber: r.sequenceNumber,
        documentNumber: r.documentNumber,
        documentDate: r.documentDate,
      })),
    );
    expect(report.isValid).toBe(true);
    expect(report.isGapless).toBe(true);
    expect(report.totalMissingCount).toBe(0n);
  });

  it('maintains contiguous 1..30 across concurrent mix of valid, validation-failed, and rolled-back requests', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();
    const key = makeKey({ documentClass: 'GOODS_RECEIPT' });

    const tasks: Array<Promise<{ sequenceNumber: bigint; documentNumber: string } | null>> = [];
    for (let i = 0; i < 50; i += 1) {
      if (i % 5 === 1) {
        tasks.push(
          service
            .assignNextNumber(undefined, {
              key,
              documentDate: '2026-06-02',
              preCommitValidate: () => {
                throw new BadRequestException('Invalid line item');
              },
            })
            .catch(() => null),
        );
      } else if (i % 5 === 3) {
        tasks.push(
          service
            .assignAndPersist(
              undefined,
              { key, documentDate: '2026-06-02' },
              async () => {
                throw new Error('DB persist rollback');
              },
            )
            .then((res) => res.allocated)
            .catch(() => null),
        );
      } else {
        tasks.push(
          service.assignAndPersist(
            undefined,
            { key, documentDate: '2026-06-02' },
            async (_tx, allocated) => allocated,
          ).then((res) => res.allocated),
        );
      }
    }

    const settled = (await Promise.all(tasks)).filter(
      (item): item is { sequenceNumber: bigint; documentNumber: string } => item !== null,
    );
    expect(settled).toHaveLength(30);

    const report = service.verifyGaplessContinuity(
      settled.map((item) => ({
        key,
        sequenceNumber: item.sequenceNumber,
        documentNumber: item.documentNumber,
        documentDate: '2026-06-02',
      })),
    );
    expect(report.isValid).toBe(true);
    expect(report.seriesReports[0].minSequence).toBe(1n);
    expect(report.seriesReports[0].maxSequence).toBe(30n);
  });

  it('isolates sequences across companyA vs companyB, branches, tenants, fiscal years, and series prefixes', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();

    const compA1 = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-A', branchCode: 'HQ' }),
      documentDate: '2026-04-01',
    });
    const compA2 = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-A', branchCode: 'HQ' }),
      documentDate: '2026-04-02',
    });
    const compB1 = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-B', branchCode: 'HQ' }),
      documentDate: '2026-04-01',
    });
    const compABranch2 = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-A', branchCode: 'BR02' }),
      documentDate: '2026-04-01',
    });
    const tenantBCompA = await service.assignNextNumber(undefined, {
      key: makeKey({ tenantId: TENANT_B, companyId: 'COMP-A', branchCode: 'HQ' }),
      documentDate: '2026-04-01',
    });
    const nextFy = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-A', branchCode: 'HQ', fiscalYear: 2027 }),
      documentDate: '2027-01-05',
    });
    const customPrefix = await service.assignNextNumber(undefined, {
      key: makeKey({ companyId: 'COMP-A', branchCode: 'HQ', seriesPrefix: 'EXP' }),
      documentDate: '2026-04-01',
    });

    expect(compA1.sequenceNumber).toBe(1n);
    expect(compA2.sequenceNumber).toBe(2n);
    expect(compB1.sequenceNumber).toBe(1n);
    expect(compABranch2.sequenceNumber).toBe(1n);
    expect(tenantBCompA.sequenceNumber).toBe(1n);
    expect(nextFy.sequenceNumber).toBe(1n);
    expect(nextFy.documentNumber).toBe('SI-2027-000001');
    expect(customPrefix.sequenceNumber).toBe(1n);
    expect(customPrefix.documentNumber).toBe('EXP-2026-000001');

    // Verify TenantScope.within was called with the matching normalized tenant UUIDs.
    expect(harness.scopeCalls.map((c) => c.tenantId)).toEqual([
      TENANT_A,
      TENANT_A,
      TENANT_A,
      TENANT_A,
      TENANT_B,
      TENANT_A,
      TENANT_A,
    ]);
  });

  it('replays identical idempotency key and returns HTTP 409 on fingerprint mismatch without burning a number', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();
    const key = makeKey();
    const lockSpy = jest.spyOn(harness.port, 'lockAndIncrement');

    const first = await service.assignNextNumber(undefined, {
      key,
      documentDate: '2026-07-01',
      idempotencyKey: 'req-42',
      requestFingerprint: 'sha256:payload-v1',
    });
    expect(first.sequenceNumber).toBe(1n);
    expect(first.reused).toBe(false);

    const replay = await service.assignNextNumber(undefined, {
      key,
      documentDate: '2026-07-01',
      idempotencyKey: 'req-42',
      requestFingerprint: 'sha256:payload-v1',
    });
    expect(replay.sequenceNumber).toBe(1n);
    expect(replay.documentNumber).toBe('SI-2026-000001');
    expect(replay.reused).toBe(true);

    await expect(
      service.assignNextNumber(undefined, {
        key,
        documentDate: '2026-07-01',
        idempotencyKey: 'req-42',
        requestFingerprint: 'sha256:different-payload',
      }),
    ).rejects.toThrow(ConflictException);

    // Concurrent duplicate requests with the same idempotencyKey serialize via acquireIdempotencyLock.
    const [concA, concB] = await Promise.all([
      service.assignNextNumber(undefined, {
        key,
        documentDate: '2026-07-02',
        idempotencyKey: 'req-99',
        requestFingerprint: 'sha256:conc',
      }),
      service.assignNextNumber(undefined, {
        key,
        documentDate: '2026-07-02',
        idempotencyKey: 'req-99',
        requestFingerprint: 'sha256:conc',
      }),
    ]);
    expect(concA.sequenceNumber).toBe(2n);
    expect(concB.sequenceNumber).toBe(2n);
    expect([concA.reused, concB.reused].sort()).toEqual([false, true]);

    expect(lockSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed on invalid tenant/key/date/idempotency inputs and corrupt counter responses', async () => {
    const harness = new TransactionalCounterHarness();
    const service = harness.makeService();

    expect(() => normalizeSequenceKey(makeKey({ tenantId: '' }))).toThrow(BadRequestException);
    expect(() => normalizeSequenceKey(makeKey({ tenantId: 'not-a-uuid' }))).toThrow(BadRequestException);
    expect(() => normalizeSequenceKey(makeKey({ companyId: 'COMP|A' }))).toThrow(BadRequestException);
    expect(() => normalizeSequenceKey(makeKey({ branchCode: '   ' }))).toThrow(BadRequestException);
    expect(() => normalizeSequenceKey(makeKey({ fiscalYear: 1200 }))).toThrow(BadRequestException);
    expect(() =>
      normalizeSequenceKey(makeKey({ documentClass: 'UNKNOWN' as EntitySequenceKey['documentClass'] })),
    ).toThrow(BadRequestException);
    expect(() => normalizeSequenceKey(makeKey({ seriesPrefix: 'BAD/PREFIX' }))).toThrow(BadRequestException);

    expect(() => assertStrictIsoDate('2026-02-30')).toThrow(BadRequestException);
    expect(() => assertStrictIsoDate('1405-07-31')).toThrow(BadRequestException);
    expect(assertStrictIsoDate('1405-06-31')).toBe('1405-06-31');
    expect(assertStrictIsoDate('2026-08-15')).toBe('2026-08-15');

    // Missing fingerprint with idempotencyKey
    await expect(
      service.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-08-01',
        idempotencyKey: 'only-key',
      }),
    ).rejects.toThrow(BadRequestException);

    // Invalid counter port return (0n)
    const badService = new EntityDocumentSequencerService(harness.scope, {
      lockAndIncrement: async () => 0n,
    });
    await expect(
      badService.assignNextNumber(undefined, {
        key: makeKey(),
        documentDate: '2026-08-01',
      }),
    ).rejects.toThrow(InternalServerErrorException);
  });

  describe('verifyGaplessContinuity', () => {
    it('returns clean report for empty input and valid contiguous series', () => {
      const harness = new TransactionalCounterHarness();
      const service = harness.makeService();

      const empty = service.verifyGaplessContinuity([]);
      expect(empty.isValid).toBe(true);
      expect(empty.totalEntries).toBe(0);
      expect(empty.totalSeries).toBe(0);
      expect(empty.totalMissingCount).toBe(0n);

      const key = makeKey();
      const clean = service.verifyGaplessContinuity([
        { key, sequenceNumber: 1n, documentNumber: 'SI-2026-000001', documentDate: '2026-01-01' },
        { key, sequenceNumber: 2n, documentNumber: 'SI-2026-000002', documentDate: '2026-01-02' },
        { key, sequenceNumber: 3n, documentNumber: 'SI-2026-000003', documentDate: '2026-01-02' },
      ]);
      expect(clean.isValid).toBe(true);
      expect(clean.isGapless).toBe(true);
      expect(clean.isChronologicallyOrdered).toBe(true);
    });

    it('detects leading gaps, interior missing ranges, duplicates, out-of-order dates, and format mismatches', () => {
      const harness = new TransactionalCounterHarness();
      const service = harness.makeService();
      const key = makeKey();

      const entries: SequenceAuditEntry[] = [
        { key, sequenceNumber: 3n, documentNumber: 'SI-2026-000003', documentDate: '2026-02-10' },
        { key, sequenceNumber: 4n, documentNumber: 'SI-2026-4', documentDate: '2026-02-09' },
        { key, sequenceNumber: 4n, documentNumber: 'SI-2026-000004', documentDate: '2026-02-11' },
        { key, sequenceNumber: 7n, documentNumber: 'SI-2026-000007', documentDate: '2026-02-12' },
        { key, sequenceNumber: 10n, documentNumber: 'SI-2026-000010', documentDate: '2026-02-05' },
        { key, sequenceNumber: 0n, documentNumber: 'SI-2026-000000', documentDate: '2026-02-01' },
      ];

      const report = service.verifyGaplessContinuity(entries);
      expect(report.isValid).toBe(false);
      expect(report.isGapless).toBe(false);
      expect(report.isChronologicallyOrdered).toBe(false);
      expect(report.totalMissingCount).toBe(6n);

      const series = report.seriesReports[0];
      expect(series.missingRanges).toEqual([
        { from: 1n, to: 2n, count: 2n },
        { from: 5n, to: 6n, count: 2n },
        { from: 8n, to: 9n, count: 2n },
      ]);
      expect(series.duplicateSequences).toHaveLength(1);
      expect(series.duplicateSequences[0].sequenceNumber).toBe(4n);
      expect(series.duplicateSequences[0].count).toBe(2);
      expect(series.invalidSequences).toHaveLength(1);
      expect(series.invalidSequences[0].sequenceNumber).toBe(0n);
      expect(series.outOfOrderDates).toEqual([
        {
          previousSequence: 3n,
          currentSequence: 4n,
          previousDocumentNumber: 'SI-2026-000003',
          currentDocumentNumber: 'SI-2026-4',
          previousDate: '2026-02-10',
          currentDate: '2026-02-09',
        },
        {
          previousSequence: 7n,
          currentSequence: 10n,
          previousDocumentNumber: 'SI-2026-000007',
          currentDocumentNumber: 'SI-2026-000010',
          previousDate: '2026-02-12',
          currentDate: '2026-02-05',
        },
      ]);
      expect(series.formatMismatches).toEqual([
        {
          sequenceNumber: 4n,
          actualDocumentNumber: 'SI-2026-4',
          expectedDocumentNumber: 'SI-2026-000004',
        },
      ]);
    });

    it('supports custom expectedStartSequence and exact bigint sequences above MAX_SAFE_INTEGER', () => {
      const harness = new TransactionalCounterHarness();
      const service = harness.makeService();
      const key = makeKey({ documentClass: 'FIXED_ASSET_DISPOSAL' });
      const start = 9007199254740993n;

      const entries: SequenceAuditEntry[] = [
        {
          key,
          sequenceNumber: start,
          documentNumber: formatStatutoryDocumentNumber('FA', 2026, start, 6),
          documentDate: '2026-09-01',
        },
        {
          key,
          sequenceNumber: start + 1n,
          documentNumber: formatStatutoryDocumentNumber('FA', 2026, start + 1n, 6),
          documentDate: '2026-09-02',
        },
        {
          key,
          sequenceNumber: start + 3n,
          documentNumber: formatStatutoryDocumentNumber('FA', 2026, start + 3n, 6),
          documentDate: '2026-09-03',
        },
      ];

      const report = service.verifyGaplessContinuity(entries, {
        expectedStartSequence: start,
      });
      expect(report.isGapless).toBe(false);
      expect(report.seriesReports[0].missingRanges).toEqual([
        { from: start + 2n, to: start + 2n, count: 1n },
      ]);
      expect(report.seriesReports[0].minSequence).toBe(start);
      expect(report.seriesReports[0].maxSequence).toBe(start + 3n);
    });

    it('evaluates multiple companies independently in a single audit call', () => {
      const harness = new TransactionalCounterHarness();
      const service = harness.makeService();
      const keyA = makeKey({ companyId: 'COMP-A' });
      const keyB = makeKey({ companyId: 'COMP-B' });

      const report = service.verifyGaplessContinuity([
        { key: keyA, sequenceNumber: 1n, documentNumber: 'SI-2026-000001', documentDate: '2026-03-01' },
        { key: keyA, sequenceNumber: 2n, documentNumber: 'SI-2026-000002', documentDate: '2026-03-02' },
        { key: keyB, sequenceNumber: 1n, documentNumber: 'SI-2026-000001', documentDate: '2026-03-01' },
        { key: keyB, sequenceNumber: 3n, documentNumber: 'SI-2026-000003', documentDate: '2026-03-02' },
      ]);

      expect(report.totalSeries).toBe(2);
      expect(report.isGapless).toBe(false);
      const reportA = report.seriesReports.find((r) => r.key.companyId === 'COMP-A')!;
      const reportB = report.seriesReports.find((r) => r.key.companyId === 'COMP-B')!;
      expect(reportA.isValid).toBe(true);
      expect(reportB.isGapless).toBe(false);
      expect(reportB.missingRanges).toEqual([{ from: 2n, to: 2n, count: 1n }]);
    });
  });
});
