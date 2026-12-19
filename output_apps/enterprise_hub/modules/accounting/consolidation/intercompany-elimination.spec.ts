import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { EntityManager } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import {
  CompanyTenantRecord,
  ConsolidationEliminationRequest,
  ConsolidationEliminationRun,
  ConsolidationRepositoryPort,
  EntityTrialBalanceLine,
  IntercompanyInventoryLot,
  IntercompanyRelationship,
} from './consolidation.types';
import { IntercompanyEliminationService } from './intercompany-elimination.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const CO_PARENT = 'co-parent';
const CO_SUB_1 = 'co-sub-1';
const CO_SUB_2 = 'co-sub-2';
const CO_FOREIGN = 'co-foreign';

function makeCompany(
  tenantId: string,
  companyId: string,
  overrides: Partial<CompanyTenantRecord> = {},
): CompanyTenantRecord {
  return {
    tenantId,
    companyId,
    code: companyId.toUpperCase(),
    name: `Entity ${companyId}`,
    functionalCurrency: 'EUR',
    active: true,
    ...overrides,
  };
}

function makeHarness(initialCompanies: CompanyTenantRecord[]) {
  const managerToken = { __brand: 'mock-entity-manager' } as unknown as EntityManager;
  const runCalls: Array<{ tenantId: string }> = [];
  const savedRuns = new Map<string, ConsolidationEliminationRun>();
  const saveCalls: ConsolidationEliminationRun[] = [];
  const managerAssertions: Array<{ op: string; sameManager: boolean }> = [];

  const tenantScope = {
    run: jest.fn(async <T>(tenantId: string, fn: (manager: EntityManager) => Promise<T>) => {
      if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
        throw new Error('TenantScope needs a valid tenant id');
      }
      runCalls.push({ tenantId });
      return fn(managerToken);
    }),
  } as unknown as TenantScope;

  const repository: ConsolidationRepositoryPort = {
    findCompaniesInTenant: jest.fn(async (manager, tenantId, companyIds) => {
      managerAssertions.push({ op: 'findCompaniesInTenant', sameManager: manager === managerToken });
      return initialCompanies.filter(
        (c) => c.tenantId === tenantId && companyIds.includes(c.companyId),
      );
    }),
    findRunByIdempotencyKey: jest.fn(async (manager, tenantId, idempotencyKey) => {
      managerAssertions.push({ op: 'findRunByIdempotencyKey', sameManager: manager === managerToken });
      return savedRuns.get(`${tenantId}:${idempotencyKey}`) ?? null;
    }),
    saveRun: jest.fn(async (manager, tenantId, run) => {
      managerAssertions.push({ op: 'saveRun', sameManager: manager === managerToken });
      savedRuns.set(`${tenantId}:${run.idempotencyKey}`, run);
      saveCalls.push(run);
      return run;
    }),
  };

  const service = new IntercompanyEliminationService(tenantScope, repository);

  return { service, tenantScope, repository, runCalls, savedRuns, saveCalls, managerAssertions };
}

function threeCompanyBalancedLines(tenantId = TENANT_A): EntityTrialBalanceLine[] {
  return [
    // External line — must be ignored by IC eliminations.
    {
      tenantId,
      companyId: CO_PARENT,
      accountCode: '4000',
      accountNature: 'EXTERNAL',
      currency: 'EUR',
      debitMinor: 0n,
      creditMinor: 999_000_00n,
    },
    // Pair 1: CO_PARENT -> CO_SUB_1 AR/AP = 250.00 EUR
    {
      tenantId,
      companyId: CO_PARENT,
      branchId: 'br-hq',
      costCenter1: 'KOST1-FIN',
      costCenter2: 'KOST2-GRP',
      accountCode: '1150',
      accountNature: 'IC_RECEIVABLE',
      currency: 'EUR',
      debitMinor: 25_000n,
      creditMinor: 0n,
      counterpartyCompanyId: CO_SUB_1,
    },
    {
      tenantId,
      companyId: CO_SUB_1,
      branchId: 'br-ops-1',
      costCenter1: 'KOST1-OPS',
      costCenter2: 'KOST2-P1',
      accountCode: '2150',
      accountNature: 'IC_PAYABLE',
      currency: 'EUR',
      debitMinor: 0n,
      creditMinor: 25_000n,
      counterpartyCompanyId: CO_PARENT,
    },
    // Pair 2: CO_PARENT -> CO_SUB_1 Rev/Exp = 250.00 EUR
    {
      tenantId,
      companyId: CO_PARENT,
      branchId: 'br-hq',
      costCenter1: 'KOST1-MGMT',
      accountCode: '4100',
      accountNature: 'IC_REVENUE',
      currency: 'EUR',
      debitMinor: 0n,
      creditMinor: 25_000n,
      counterpartyCompanyId: CO_SUB_1,
    },
    {
      tenantId,
      companyId: CO_SUB_1,
      branchId: 'br-ops-1',
      costCenter1: 'KOST1-ADMIN',
      accountCode: '6100',
      accountNature: 'IC_EXPENSE',
      currency: 'EUR',
      debitMinor: 25_000n,
      creditMinor: 0n,
      counterpartyCompanyId: CO_PARENT,
    },
    // Pair 3: CO_SUB_1 -> CO_SUB_2 AR/AP = 180.00 EUR
    {
      tenantId,
      companyId: CO_SUB_1,
      accountCode: '1151',
      accountNature: 'IC_RECEIVABLE',
      currency: 'EUR',
      debitMinor: 18_000n,
      creditMinor: 0n,
      counterpartyCompanyId: CO_SUB_2,
    },
    {
      tenantId,
      companyId: CO_SUB_2,
      accountCode: '2151',
      accountNature: 'IC_PAYABLE',
      currency: 'EUR',
      debitMinor: 0n,
      creditMinor: 18_000n,
      counterpartyCompanyId: CO_SUB_1,
    },
    // Pair 4: CO_SUB_2 -> CO_PARENT reverse direction Rev/Exp = 75.00 EUR
    {
      tenantId,
      companyId: CO_SUB_2,
      accountCode: '4102',
      accountNature: 'IC_REVENUE',
      currency: 'EUR',
      debitMinor: 0n,
      creditMinor: 7_500n,
      counterpartyCompanyId: CO_PARENT,
    },
    {
      tenantId,
      companyId: CO_PARENT,
      accountCode: '6102',
      accountNature: 'IC_EXPENSE',
      currency: 'EUR',
      debitMinor: 7_500n,
      creditMinor: 0n,
      counterpartyCompanyId: CO_SUB_2,
    },
  ];
}

function baseRequest(
  overrides: Partial<ConsolidationEliminationRequest> = {},
): ConsolidationEliminationRequest {
  return {
    tenantId: TENANT_A,
    groupCompanyIds: [CO_PARENT, CO_SUB_1, CO_SUB_2],
    periodEndDate: '2026-12-31',
    reportingCurrency: 'EUR',
    idempotencyKey: 'consol-2026-12-001',
    toleranceMinor: 0n,
    trialBalanceLines: threeCompanyBalancedLines(TENANT_A),
    ...overrides,
  };
}

describe('IntercompanyEliminationService', () => {
  const companies = [
    makeCompany(TENANT_A, CO_PARENT),
    makeCompany(TENANT_A, CO_SUB_1),
    makeCompany(TENANT_A, CO_SUB_2),
    makeCompany(TENANT_B, CO_FOREIGN),
  ];

  it('eliminates balanced 3-company AR/AP (§303) and Rev/Exp (§305) inside TenantScope', async () => {
    const { service, runCalls, managerAssertions } = makeHarness(companies);

    const run = await service.runElimination(baseRequest());

    expect(run.status).toBe('ELIMINATED');
    expect(run.tenantId).toBe(TENANT_A);
    expect(run.groupCompanyIds).toEqual([CO_PARENT, CO_SUB_1, CO_SUB_2]);
    expect(run.suspenseReport.hasDrift).toBe(false);
    expect(run.suspenseReport.totalAbsoluteDriftMinor).toBe(0n);
    expect(run.totals.totalArApEliminatedMinor).toBe(43_000n);
    expect(run.totals.totalRevExpEliminatedMinor).toBe(32_500n);
    expect(run.totals.totalProposalDebitMinor).toBe(75_500n);
    expect(run.totals.totalProposalCreditMinor).toBe(75_500n);
    expect(run.totals.allProposalsBalanced).toBe(true);
    expect(run.proposals).toHaveLength(4);
    expect(run.proposals.every((p) => p.appendOnly && p.balanced && p.totalDebitMinor === p.totalCreditMinor)).toBe(true);

    // Every DB port call happened inside TenantScope.run with the exact scoped EntityManager.
    expect(runCalls).toEqual([{ tenantId: TENANT_A }]);
    expect(managerAssertions.every((a) => a.sameManager)).toBe(true);
  });

  it('preserves branchId, KOST1, and KOST2 dimensions separately from tenantId and companyId', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(baseRequest());
    const arApParentSub1 = run.proposals.find(
      (p) => p.pairKey === `ARAP:${CO_PARENT}->${CO_SUB_1}:EUR`,
    );

    expect(arApParentSub1).toBeDefined();
    const payableLine = arApParentSub1!.lines.find((l) => l.companyId === CO_SUB_1)!;
    const receivableLine = arApParentSub1!.lines.find((l) => l.companyId === CO_PARENT)!;

    expect(payableLine.tenantId).toBe(TENANT_A);
    expect(payableLine.branchId).toBe('br-ops-1');
    expect(payableLine.costCenter1).toBe('KOST1-OPS');
    expect(payableLine.costCenter2).toBe('KOST2-P1');
    expect(payableLine.debitMinor).toBe(25_000n);
    expect(payableLine.creditMinor).toBe(0n);

    expect(receivableLine.tenantId).toBe(TENANT_A);
    expect(receivableLine.branchId).toBe('br-hq');
    expect(receivableLine.costCenter1).toBe('KOST1-FIN');
    expect(receivableLine.costCenter2).toBe('KOST2-GRP');
    expect(receivableLine.debitMinor).toBe(0n);
    expect(receivableLine.creditMinor).toBe(25_000n);
  });

  it('handles huge bigint minor-unit balances beyond Number.MAX_SAFE_INTEGER with zero drift', async () => {
    const { service } = makeHarness(companies);
    const huge = 900_000_000_000_000_001n;

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: huge,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: huge,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.totals.totalArApEliminatedMinor).toBe(huge);
    expect(run.totals.totalProposalDebitMinor).toBe(huge);
    expect(run.totals.totalProposalCreditMinor).toBe(huge);
    expect(run.totals.allProposalsBalanced).toBe(true);
  });

  it('keeps EUR and USD intercompany pairs isolated without mixing currencies', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 10_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 10_000n,
            counterpartyCompanyId: CO_PARENT,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1155',
            accountNature: 'IC_RECEIVABLE',
            currency: 'USD',
            debitMinor: 4_500n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2155',
            accountNature: 'IC_PAYABLE',
            currency: 'USD',
            debitMinor: 0n,
            creditMinor: 4_500n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.proposals.map((p) => p.currency).sort()).toEqual(['EUR', 'USD']);
    expect(run.proposals.every((p) => p.balanced)).toBe(true);
  });

  it('flags unreconciled positive AR/AP drift within tolerance into a balanced suspense proposal', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        toleranceMinor: 500n,
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 10_250n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 10_000n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.status).toBe('ELIMINATED_WITH_SUSPENSE');
    expect(run.suspenseReport.hasDrift).toBe(true);
    expect(run.suspenseReport.totalAbsoluteDriftMinor).toBe(250n);
    expect(run.totals.fxOrTimingDifferenceMinor).toBe(250n);
    expect(run.suspenseReport.items[0].fxOrTimingDifferenceMinor).toBe(250n);
    expect(run.suspenseReport.items[0].suspenseAccountCode).toBe('1999');

    const suspense = run.proposals.find((p) => p.category === 'FX_TIMING_SUSPENSE')!;
    expect(suspense.balanced).toBe(true);
    expect(suspense.totalDebitMinor).toBe(250n);
    expect(suspense.totalCreditMinor).toBe(250n);
    expect(suspense.lines.find((l) => l.accountCode === '1999')?.debitMinor).toBe(250n);
  });

  it('flags unreconciled negative Rev/Exp drift (expense > revenue) within tolerance cleanly', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        toleranceMinor: 100n,
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '4100',
            accountNature: 'IC_REVENUE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 9_920n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '6100',
            accountNature: 'IC_EXPENSE',
            currency: 'EUR',
            debitMinor: 10_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.status).toBe('ELIMINATED_WITH_SUSPENSE');
    expect(run.totals.totalRevExpEliminatedMinor).toBe(9_920n);
    expect(run.totals.fxOrTimingDifferenceMinor).toBe(-80n);
    expect(run.proposals.every((p) => p.balanced)).toBe(true);
    const suspense = run.proposals.find((p) => p.category === 'FX_TIMING_SUSPENSE')!;
    expect(suspense.lines.find((l) => l.accountCode === '1999')?.debitMinor).toBe(80n);
  });

  it('refuses unreconciled drift exceeding tolerance with HTTP 422 and persists nothing', async () => {
    const { service, saveCalls } = makeHarness(companies);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          toleranceMinor: 100n,
          trialBalanceLines: [
            {
              tenantId: TENANT_A,
              companyId: CO_PARENT,
              accountCode: '1150',
              accountNature: 'IC_RECEIVABLE',
              currency: 'EUR',
              debitMinor: 10_101n,
              creditMinor: 0n,
              counterpartyCompanyId: CO_SUB_1,
            },
            {
              tenantId: TENANT_A,
              companyId: CO_SUB_1,
              accountCode: '2150',
              accountNature: 'IC_PAYABLE',
              currency: 'EUR',
              debitMinor: 0n,
              creditMinor: 10_000n,
              counterpartyCompanyId: CO_PARENT,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);

    expect(saveCalls).toHaveLength(0);
  });

  it('computes HGB §304 unrealized intercompany inventory profit in exact bigint BPS with half-up rounding', async () => {
    const { service } = makeHarness(companies);
    const lots: IntercompanyInventoryLot[] = [
      {
        lotId: 'LOT-001',
        tenantId: TENANT_A,
        companyId: CO_SUB_1,
        sellerCompanyId: CO_PARENT,
        buyerCompanyId: CO_SUB_1,
        branchId: 'br-wh-1',
        costCenter1: 'KOST1-LOG',
        costCenter2: 'KOST2-INV',
        currency: 'EUR',
        endingInventoryTransferMinor: 100_000n,
        marginBps: 2_500n, // 25.00% -> 25_000n
      },
      {
        lotId: 'LOT-002',
        tenantId: TENANT_A,
        companyId: CO_SUB_2,
        sellerCompanyId: CO_SUB_1,
        buyerCompanyId: CO_SUB_2,
        currency: 'EUR',
        endingInventoryTransferMinor: 10_005n,
        marginBps: 500n, // 10_005 * 500 / 10_000 = 500.25 -> 500n; test half-up separately below
      },
      {
        lotId: 'LOT-003-HALF-UP',
        tenantId: TENANT_A,
        companyId: CO_SUB_2,
        sellerCompanyId: CO_PARENT,
        buyerCompanyId: CO_SUB_2,
        currency: 'EUR',
        endingInventoryTransferMinor: 10_010n,
        marginBps: 500n, // 10_010 * 500 / 10_000 = 500.5 -> 501n (half-up)
      },
      {
        lotId: 'LOT-004-ZERO',
        tenantId: TENANT_A,
        companyId: CO_SUB_1,
        sellerCompanyId: CO_PARENT,
        buyerCompanyId: CO_SUB_1,
        currency: 'EUR',
        endingInventoryTransferMinor: 50_000n,
        marginBps: 0n,
      },
    ];

    const run = await service.runElimination(
      baseRequest({
        trialBalanceLines: [],
        inventoryLots: lots,
      }),
    );

    const byLot = new Map(run.inventoryEliminations.map((i) => [i.lotId, i.unrealizedProfitMinor]));
    expect(byLot.get('LOT-001')).toBe(25_000n);
    expect(byLot.get('LOT-002')).toBe(500n);
    expect(byLot.get('LOT-003-HALF-UP')).toBe(501n);
    expect(byLot.get('LOT-004-ZERO')).toBe(0n);

    expect(run.totals.totalUnrealizedProfitEliminatedMinor).toBe(26_001n);
    // LOT-004-ZERO creates no proposal.
    expect(run.proposals).toHaveLength(3);
    expect(run.proposals.every((p) => p.category === 'HGB_304_UNREALIZED_INVENTORY_PROFIT' && p.balanced)).toBe(true);

    const lot1Prop = run.proposals.find((p) => p.pairKey.endsWith('LOT-001'))!;
    expect(lot1Prop.lines[0].accountCode).toBe('5100');
    expect(lot1Prop.lines[0].debitMinor).toBe(25_000n);
    expect(lot1Prop.lines[0].costCenter1).toBe('KOST1-LOG');
    expect(lot1Prop.lines[1].accountCode).toBe('1300');
    expect(lot1Prop.lines[1].creditMinor).toBe(25_000n);
    expect(lot1Prop.lines[1].companyId).toBe(CO_SUB_1);
  });

  it('rejects out-of-range marginBps and negative inventory values', async () => {
    const { service } = makeHarness(companies);

    await expect(
      service.runElimination(
        baseRequest({
          trialBalanceLines: [],
          inventoryLots: [
            {
              lotId: 'BAD-MARGIN',
              tenantId: TENANT_A,
              companyId: CO_SUB_1,
              sellerCompanyId: CO_PARENT,
              buyerCompanyId: CO_SUB_1,
              currency: 'EUR',
              endingInventoryTransferMinor: 1_000n,
              marginBps: 10_001n,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.runElimination(
        baseRequest({
          trialBalanceLines: [],
          inventoryLots: [
            {
              lotId: 'NEG-INV',
              tenantId: TENANT_A,
              companyId: CO_SUB_1,
              sellerCompanyId: CO_PARENT,
              buyerCompanyId: CO_SUB_1,
              currency: 'EUR',
              endingInventoryTransferMinor: -1n,
              marginBps: 1_000n,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails closed on invalid tenantId, empty groupCompanyIds, or single-company consolidation', async () => {
    const { service } = makeHarness(companies);

    await expect(service.runElimination(baseRequest({ tenantId: '' }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.runElimination(baseRequest({ tenantId: 'not-a-uuid' }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.runElimination(baseRequest({ groupCompanyIds: [] }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.runElimination(baseRequest({ groupCompanyIds: [CO_PARENT, CO_PARENT] })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails closed with ForbiddenException when groupCompanyIds includes a cross-tenant or missing entity', async () => {
    const { service, saveCalls } = makeHarness(companies);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_FOREIGN],
          trialBalanceLines: [],
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, 'co-nonexistent'],
          trialBalanceLines: [],
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(saveCalls).toHaveLength(0);
  });

  it('fails closed with ForbiddenException if repository returns a cross-tenant company record', async () => {
    const { service, repository } = makeHarness(companies);
    (repository.findCompaniesInTenant as jest.Mock).mockResolvedValueOnce([
      makeCompany(TENANT_A, CO_PARENT),
      makeCompany(TENANT_B, CO_SUB_1),
    ]);

    await expect(
      service.runElimination(baseRequest({ groupCompanyIds: [CO_PARENT, CO_SUB_1], trialBalanceLines: [] })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('fails closed with ForbiddenException on cross-tenant trialBalanceLine, inventoryLot, or relationship', async () => {
    const { service } = makeHarness(companies);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [
            {
              tenantId: TENANT_B,
              companyId: CO_PARENT,
              accountCode: '1150',
              accountNature: 'IC_RECEIVABLE',
              currency: 'EUR',
              debitMinor: 100n,
              creditMinor: 0n,
              counterpartyCompanyId: CO_SUB_1,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [],
          inventoryLots: [
            {
              lotId: 'LOT-CROSS',
              tenantId: TENANT_B,
              companyId: CO_SUB_1,
              sellerCompanyId: CO_PARENT,
              buyerCompanyId: CO_SUB_1,
              currency: 'EUR',
              endingInventoryTransferMinor: 100n,
              marginBps: 500n,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [],
          relationships: [
            {
              id: 'rel-cross',
              tenantId: TENANT_B,
              sellerCompanyId: CO_PARENT,
              buyerCompanyId: CO_SUB_1,
              relationshipType: 'PARENT_SUBSIDIARY',
              effectiveFrom: '2026-01-01',
              active: true,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects inactive company, self-IC line, missing counterparty, and negative amounts', async () => {
    const inactive = [
      makeCompany(TENANT_A, CO_PARENT),
      makeCompany(TENANT_A, CO_SUB_1, { active: false }),
    ];
    const { service } = makeHarness(inactive);

    await expect(
      service.runElimination(
        baseRequest({ groupCompanyIds: [CO_PARENT, CO_SUB_1], trialBalanceLines: [] }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const activeHarness = makeHarness(companies);
    await expect(
      activeHarness.service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [
            {
              tenantId: TENANT_A,
              companyId: CO_PARENT,
              accountCode: '1150',
              accountNature: 'IC_RECEIVABLE',
              currency: 'EUR',
              debitMinor: 100n,
              creditMinor: 0n,
              counterpartyCompanyId: CO_PARENT,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      activeHarness.service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [
            {
              tenantId: TENANT_A,
              companyId: CO_PARENT,
              accountCode: '1150',
              accountNature: 'IC_RECEIVABLE',
              currency: 'EUR',
              debitMinor: 100n,
              creditMinor: 0n,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      activeHarness.service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          trialBalanceLines: [
            {
              tenantId: TENANT_A,
              companyId: CO_PARENT,
              accountCode: '1150',
              accountNature: 'IC_RECEIVABLE',
              currency: 'EUR',
              debitMinor: -10n,
              creditMinor: 0n,
              counterpartyCompanyId: CO_SUB_1,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('validates active intercompany relationship registry when provided', async () => {
    const { service } = makeHarness(companies);
    const activeRel: IntercompanyRelationship[] = [
      {
        id: 'rel-1',
        tenantId: TENANT_A,
        sellerCompanyId: CO_PARENT,
        buyerCompanyId: CO_SUB_1,
        relationshipType: 'PARENT_SUBSIDIARY',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-12-31',
        active: true,
      },
    ];

    const ok = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        relationships: activeRel,
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '4100',
            accountNature: 'IC_REVENUE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 5_000n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '6100',
            accountNature: 'IC_EXPENSE',
            currency: 'EUR',
            debitMinor: 5_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );
    expect(ok.status).toBe('ELIMINATED');

    // Expired relationship refused fail-closed.
    await expect(
      service.runElimination(
        baseRequest({
          idempotencyKey: 'consol-rel-expired',
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          relationships: [{ ...activeRel[0], effectiveTo: '2026-11-30' }],
          trialBalanceLines: [
            {
              tenantId: TENANT_A,
              companyId: CO_PARENT,
              accountCode: '4100',
              accountNature: 'IC_REVENUE',
              currency: 'EUR',
              debitMinor: 0n,
              creditMinor: 5_000n,
              counterpartyCompanyId: CO_SUB_1,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('replays identical idempotent snapshot (order-independent) without duplicating runs', async () => {
    const { service, saveCalls } = makeHarness(companies);

    const first = await service.runElimination(baseRequest());
    expect(first.idempotentReplay).toBe(false);

    const reorderedLines = [...threeCompanyBalancedLines(TENANT_A)].reverse();
    const replay = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_SUB_2, CO_PARENT, CO_SUB_1],
        trialBalanceLines: reorderedLines,
      }),
    );

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.runId).toBe(first.runId);
    expect(replay.requestFingerprint).toBe(first.requestFingerprint);
    expect(saveCalls).toHaveLength(1);
  });

  it('throws HTTP 409 ConflictException when reusing idempotencyKey with a divergent snapshot', async () => {
    const { service, saveCalls } = makeHarness(companies);

    await service.runElimination(baseRequest());

    const alteredLines = threeCompanyBalancedLines(TENANT_A).map((line) =>
      line.accountCode === '1150' ? { ...line, debitMinor: 25_001n } : line,
    );

    await expect(
      service.runElimination(baseRequest({ trialBalanceLines: alteredLines })),
    ).rejects.toBeInstanceOf(ConflictException);

    await expect(
      service.runElimination(baseRequest({ toleranceMinor: 100n })),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(saveCalls).toHaveLength(1);
  });

  it('handles net-negative reversal AR/AP balances cleanly with balanced proposals', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 3_000n, // credit note reversal exceeding open AR
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 3_000n, // debit note matching reversal
            creditMinor: 0n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.status).toBe('ELIMINATED');
    expect(run.totals.totalArApEliminatedMinor).toBe(3_000n);
    expect(run.proposals).toHaveLength(1);
    expect(run.proposals[0].balanced).toBe(true);
    expect(run.proposals[0].totalDebitMinor).toBe(3_000n);
    expect(run.proposals[0].totalCreditMinor).toBe(3_000n);
  });

  it('preserves distinct lines for multiple IC sub-accounts (1150 & 1151) without overwriting account codes', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        toleranceMinor: 5_000n,
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            branchId: 'br-a',
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 15_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            branchId: 'br-b',
            accountCode: '1151',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 12_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 25_000n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.status).toBe('ELIMINATED_WITH_SUSPENSE');
    const elim = run.proposals.find((p) => p.category === 'HGB_303_AR_AP')!;
    expect(elim.balanced).toBe(true);
    const elim1150 = elim.lines.find((l) => l.accountCode === '1150')!;
    const elim1151 = elim.lines.find((l) => l.accountCode === '1151')!;
    const elim2150 = elim.lines.find((l) => l.accountCode === '2150')!;
    expect(elim1150.creditMinor).toBe(15_000n);
    expect(elim1150.branchId).toBe('br-a');
    expect(elim1151.creditMinor).toBe(10_000n);
    expect(elim1151.branchId).toBe('br-b');
    expect(elim2150.debitMinor).toBe(25_000n);

    const susp = run.proposals.find((p) => p.category === 'FX_TIMING_SUSPENSE')!;
    expect(susp.balanced).toBe(true);
    expect(susp.lines.find((l) => l.accountCode === '1151')!.creditMinor).toBe(2_000n);
    expect(susp.lines.find((l) => l.accountCode === '1999')!.debitMinor).toBe(2_000n);

    expect(run.suspenseReport.items[0].sideAAccountCode).toBe('1150,1151');
    expect(run.suspenseReport.items[0].sideBAccountCode).toBe('2150');
  });

  it('balances mixed-sign sub-accounts cleanly across elimination lines', async () => {
    const { service } = makeHarness(companies);

    const run = await service.runElimination(
      baseRequest({
        groupCompanyIds: [CO_PARENT, CO_SUB_1],
        trialBalanceLines: [
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1150',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 15_000n,
            creditMinor: 0n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_PARENT,
            accountCode: '1151',
            accountNature: 'IC_RECEIVABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 2_000n,
            counterpartyCompanyId: CO_SUB_1,
          },
          {
            tenantId: TENANT_A,
            companyId: CO_SUB_1,
            accountCode: '2150',
            accountNature: 'IC_PAYABLE',
            currency: 'EUR',
            debitMinor: 0n,
            creditMinor: 13_000n,
            counterpartyCompanyId: CO_PARENT,
          },
        ],
      }),
    );

    expect(run.status).toBe('ELIMINATED');
    expect(run.proposals).toHaveLength(1);
    const elim = run.proposals[0];
    expect(elim.balanced).toBe(true);
    expect(elim.totalDebitMinor).toBe(15_000n);
    expect(elim.totalCreditMinor).toBe(15_000n);
    expect(elim.lines.find((l) => l.accountCode === '1150')!.creditMinor).toBe(15_000n);
    expect(elim.lines.find((l) => l.accountCode === '1151')!.debitMinor).toBe(2_000n);
    expect(elim.lines.find((l) => l.accountCode === '2150')!.debitMinor).toBe(13_000n);
  });

  it('uses 24-hex-char fingerprint slice for runId and canonical decimal strings for bigint', async () => {
    const { service } = makeHarness(companies);
    const req = baseRequest({
      groupCompanyIds: [CO_PARENT, CO_SUB_1],
      toleranceMinor: 0n,
      trialBalanceLines: [
        {
          tenantId: TENANT_A,
          companyId: CO_PARENT,
          accountCode: '1150',
          accountNature: 'IC_RECEIVABLE',
          currency: 'EUR',
          debitMinor: 100n,
          creditMinor: 0n,
          counterpartyCompanyId: CO_SUB_1,
        },
        {
          tenantId: TENANT_A,
          companyId: CO_SUB_1,
          accountCode: '2150',
          accountNature: 'IC_PAYABLE',
          currency: 'EUR',
          debitMinor: 0n,
          creditMinor: 100n,
          counterpartyCompanyId: CO_PARENT,
        },
      ],
    });
    const run = await service.runElimination(req);
    expect(run.runId).toBe(`CONSOL-20261231-${run.requestFingerprint.slice(0, 24)}`);
    expect(run.runId.length).toBe(`CONSOL-20261231-`.length + 24);

    // Canonical JSON uses decimal string "100" (no trailing "n").
    const expectedCanonical = JSON.stringify({
      accounts: {
        icCogsAccountCode: '5100',
        icDriftSuspenseAccountCode: '1999',
        icExpenseAccountCode: '6100',
        icInventoryAccountCode: '1300',
        icPayableAccountCode: '2150',
        icReceivableAccountCode: '1150',
        icRevenueAccountCode: '4100',
      },
      groupCompanyIds: [CO_PARENT, CO_SUB_1],
      inventoryLots: [],
      periodEndDate: '2026-12-31',
      relationships: [],
      reportingCurrency: 'EUR',
      tenantId: TENANT_A,
      toleranceMinor: '0',
      trialBalanceLines: [
        {
          accountCode: '1150',
          accountNature: 'IC_RECEIVABLE',
          companyId: CO_PARENT,
          counterpartyCompanyId: CO_SUB_1,
          creditMinor: '0',
          currency: 'EUR',
          debitMinor: '100',
          tenantId: TENANT_A,
        },
        {
          accountCode: '2150',
          accountNature: 'IC_PAYABLE',
          companyId: CO_SUB_1,
          counterpartyCompanyId: CO_PARENT,
          creditMinor: '100',
          currency: 'EUR',
          debitMinor: '0',
          tenantId: TENANT_A,
        },
      ],
    });
    const expectedHash = createHash('sha256').update(expectedCanonical).digest('hex');
    expect(run.requestFingerprint).toBe(expectedHash);
  });

  it('rejects impossible calendar ISO dates and inverted relationship date windows', async () => {
    const { service } = makeHarness(companies);

    await expect(
      service.runElimination(baseRequest({ periodEndDate: '2026-02-31' })),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.runElimination(
        baseRequest({
          groupCompanyIds: [CO_PARENT, CO_SUB_1],
          relationships: [
            {
              id: 'rel-inverted',
              tenantId: TENANT_A,
              sellerCompanyId: CO_PARENT,
              buyerCompanyId: CO_SUB_1,
              relationshipType: 'PARENT_SUBSIDIARY',
              effectiveFrom: '2026-12-31',
              effectiveTo: '2026-01-01',
              active: true,
            },
          ],
          trialBalanceLines: [],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
