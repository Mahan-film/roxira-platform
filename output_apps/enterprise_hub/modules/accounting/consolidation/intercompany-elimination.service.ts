import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { TenantScope } from '../../access/services/tenant-scope';
import { roundMinorHalfUp } from '../money';
import {
  BPS_DENOMINATOR,
  CONSOLIDATION_REPOSITORY,
  ConsolidationEliminationAccounts,
  ConsolidationEliminationRequest,
  ConsolidationEliminationRun,
  ConsolidationRepositoryPort,
  ConsolidationSuspenseReport,
  DEFAULT_CONSOLIDATION_ACCOUNTS,
  EliminationCategory,
  EliminationJournalProposal,
  EliminationJournalProposalLine,
  EntityTrialBalanceLine,
  IntercompanyDriftItem,
  IntercompanyInventoryLot,
  IntercompanyRelationship,
  UnrealizedInventoryProfitElimination,
} from './consolidation.types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

interface BilateralDimensionAnchor {
  branchId?: string | null;
  costCenter1?: string | null;
  costCenter2?: string | null;
}

interface AccountSubBalance {
  accountCode: string;
  amountMinor: bigint;
  anchor: BilateralDimensionAnchor;
}

interface BilateralPairBucket {
  companyAId: string;
  companyBId: string;
  currency: string;
  defaultSideAAccountCode: string;
  defaultSideBAccountCode: string;
  sideAAccounts: Map<string, AccountSubBalance>;
  sideBAccounts: Map<string, AccountSubBalance>;
  sideAMinor: bigint;
  sideBMinor: bigint;
}

interface AllocatedSideResult {
  matched: AccountSubBalance[];
  remainders: AccountSubBalance[];
}

function addAccountSubBalance(
  map: Map<string, AccountSubBalance>,
  accountCode: string,
  deltaMinor: bigint,
  line: EntityTrialBalanceLine,
): void {
  const existing = map.get(accountCode);
  if (existing) {
    existing.amountMinor += deltaMinor;
    existing.anchor = pickAnchor(existing.anchor, line);
    return;
  }
  map.set(accountCode, {
    accountCode,
    amountMinor: deltaMinor,
    anchor: pickAnchor({}, line),
  });
}

function summarizeAccountCodes(
  map: Map<string, AccountSubBalance>,
  fallbackCode: string,
): string {
  const codes = Array.from(map.keys()).sort(compareAscii);
  return codes.length > 0 ? codes.join(',') : fallbackCode;
}

/**
 * Allocates `signedMatched` across distinct sub-accounts in deterministic ASCII order
 * without collapsing or overwriting sub-account codes.
 *
 * Guarantees:
 * - sum(matched) === signedMatched
 * - sum(remainders) === sum(map) - signedMatched
 * - For every account: matched + remainder === original amount
 */
function allocateSideSubBalances(
  map: Map<string, AccountSubBalance>,
  signedMatched: bigint,
): AllocatedSideResult {
  const sorted = Array.from(map.values())
    .filter((entry) => entry.amountMinor !== 0n)
    .sort((a, b) => compareAscii(a.accountCode, b.accountCode));

  if (signedMatched === 0n) {
    return {
      matched: [],
      remainders: sorted.map((e) => ({ ...e })),
    };
  }

  const positiveTarget = signedMatched > 0n;
  const matched: AccountSubBalance[] = [];
  const remainders: AccountSubBalance[] = [];
  let remainingToMatch = signedMatched;

  // Pass 1: Clear any opposite-sign sub-accounts in full so net matched equals signedMatched.
  const sameSignEntries: AccountSubBalance[] = [];
  for (const entry of sorted) {
    const isPositive = entry.amountMinor > 0n;
    if (isPositive !== positiveTarget) {
      matched.push({ ...entry });
      remainingToMatch -= entry.amountMinor;
    } else {
      sameSignEntries.push(entry);
    }
  }

  // Pass 2: Allocate remaining target across same-sign sub-accounts in sorted accountCode order.
  for (const entry of sameSignEntries) {
    if (remainingToMatch === 0n) {
      remainders.push({ ...entry });
      continue;
    }
    const takeAbs = minBigInt(absBigInt(entry.amountMinor), absBigInt(remainingToMatch));
    const takeSigned = positiveTarget ? takeAbs : -takeAbs;
    if (takeSigned !== 0n) {
      matched.push({ ...entry, amountMinor: takeSigned });
      remainingToMatch -= takeSigned;
    }
    const left = entry.amountMinor - takeSigned;
    if (left !== 0n) {
      remainders.push({ ...entry, amountMinor: left });
    }
  }

  return { matched, remainders };
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function stableStringify(value: unknown): string {
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareAscii);
  const entries = keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`);
  return `{${entries.join(',')}}`;
}

function computeSignedMatched(sideA: bigint, sideB: bigint): bigint {
  if (sideA > 0n && sideB > 0n) {
    return minBigInt(sideA, sideB);
  }
  if (sideA < 0n && sideB < 0n) {
    return -minBigInt(-sideA, -sideB);
  }
  return 0n;
}

function makeProposal(
  proposalId: string,
  category: EliminationCategory,
  pairKey: string,
  companyAId: string,
  companyBId: string,
  currency: string,
  postingDate: string,
  description: string,
  rawLines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>>,
): EliminationJournalProposal {
  const lines: EliminationJournalProposalLine[] = rawLines.map((line, index) => ({
    lineNumber: index + 1,
    ...line,
  }));
  const totalDebitMinor = lines.reduce((sum, l) => sum + l.debitMinor, 0n);
  const totalCreditMinor = lines.reduce((sum, l) => sum + l.creditMinor, 0n);
  if (totalDebitMinor !== totalCreditMinor) {
    throw new Error(
      `Consolidation invariant violated: proposal ${proposalId} is unbalanced (debit=${totalDebitMinor}, credit=${totalCreditMinor}).`,
    );
  }
  return {
    proposalId,
    category,
    pairKey,
    companyAId,
    companyBId,
    currency,
    postingDate,
    description,
    appendOnly: true,
    lines,
    totalDebitMinor,
    totalCreditMinor,
    balanced: true,
  };
}

function pushSignedLine(
  target: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>>,
  base: {
    tenantId: string;
    companyId: string;
    counterpartyCompanyId?: string;
    anchor?: BilateralDimensionAnchor;
    accountCode: string;
    accountName: string;
    currency: string;
    memo: string;
  },
  signedAmount: bigint,
  positiveSide: 'DEBIT' | 'CREDIT',
): void {
  if (signedAmount === 0n) {
    return;
  }
  const abs = absBigInt(signedAmount);
  const isDebit =
    (signedAmount > 0n && positiveSide === 'DEBIT') ||
    (signedAmount < 0n && positiveSide === 'CREDIT');
  target.push({
    tenantId: base.tenantId,
    companyId: base.companyId,
    counterpartyCompanyId: base.counterpartyCompanyId,
    branchId: base.anchor?.branchId ?? null,
    costCenter1: base.anchor?.costCenter1 ?? null,
    costCenter2: base.anchor?.costCenter2 ?? null,
    accountCode: base.accountCode,
    accountName: base.accountName,
    debitMinor: isDebit ? abs : 0n,
    creditMinor: isDebit ? 0n : abs,
    currency: base.currency,
    memo: base.memo,
  });
}

function pickAnchor(
  existing: BilateralDimensionAnchor,
  line: EntityTrialBalanceLine,
): BilateralDimensionAnchor {
  return {
    branchId: existing.branchId ?? line.branchId ?? null,
    costCenter1: existing.costCenter1 ?? line.costCenter1 ?? null,
    costCenter2: existing.costCenter2 ?? line.costCenter2 ?? null,
  };
}

function parseIsoDateUtcMs(raw: string): number | null {
  if (!ISO_DATE_RE.test(raw)) {
    return null;
  }
  const [yStr, mStr, dStr] = raw.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  const day = parseInt(dStr, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function isRelationshipActiveOn(rel: IntercompanyRelationship, asOfDate: string): boolean {
  if (!rel.active) return false;
  const asOfMs = parseIsoDateUtcMs(asOfDate);
  const fromMs = parseIsoDateUtcMs(rel.effectiveFrom);
  if (asOfMs === null || fromMs === null) return false;
  if (fromMs > asOfMs) return false;
  if (rel.effectiveTo) {
    const toMs = parseIsoDateUtcMs(rel.effectiveTo);
    if (toMs === null || toMs < asOfMs) return false;
  }
  return true;
}

/**
 * Deterministic Multi-Entity Intercompany Elimination Engine (HGB §§303–305, IFRS 10.B86(c)).
 *
 * Guarantees:
 * - Executes strictly inside `TenantScope.run(tenantId, ...)` (fail closed on missing/cross-tenant IDs).
 * - Keeps `tenantId` (RLS security boundary) separate from `companyId`, `branchId`, `KOST1`, `KOST2`.
 * - Produces append-only, balanced elimination journal proposals in pure `bigint` minor units.
 * - Flags unreconciled intercompany drift (`deltaMinor !== 0n`) into an explicit suspense report and
 *   refuses consolidation (HTTP 422) whenever `abs(deltaMinor) > toleranceMinor`.
 * - Computes unrealized intercompany inventory profit (§304) with exact integer basis-point math.
 * - Enforces idempotency fingerprint checks (same key + divergent snapshot => HTTP 409 ConflictException).
 */
@Injectable()
export class IntercompanyEliminationService {
  constructor(
    private readonly tenantScope: TenantScope,
    @Inject(CONSOLIDATION_REPOSITORY)
    private readonly repository: ConsolidationRepositoryPort,
  ) {}

  async runElimination(
    request: ConsolidationEliminationRequest,
  ): Promise<ConsolidationEliminationRun> {
    const validated = this.validateRequest(request);
    const { groupCompanyIds, accounts } = validated;
    const requestFingerprint = this.computeRequestFingerprint(request, groupCompanyIds, accounts);

    return this.tenantScope.run(request.tenantId, async (manager) => {
      // Verify every participating legal entity belongs strictly to this tenant inside RLS scope.
      const companies = await this.repository.findCompaniesInTenant(
        manager,
        request.tenantId,
        groupCompanyIds,
      );
      const companyMap = new Map<string, (typeof companies)[number]>();
      for (const company of companies) {
        if (company.tenantId !== request.tenantId) {
          throw new ForbiddenException(
            `Cross-tenant company detected inside consolidation scope: ${company.companyId}.`,
          );
        }
        companyMap.set(company.companyId, company);
      }

      for (const companyId of groupCompanyIds) {
        const record = companyMap.get(companyId);
        if (!record) {
          throw new ForbiddenException(
            `Company ${companyId} does not belong to tenant ${request.tenantId} or does not exist.`,
          );
        }
        if (!record.active) {
          throw new BadRequestException(
            `Company ${companyId} is inactive and cannot participate in consolidation.`,
          );
        }
      }

      // Enforce idempotency before generating or persisting a new run.
      const existing = await this.repository.findRunByIdempotencyKey(
        manager,
        request.tenantId,
        request.idempotencyKey,
      );
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          throw new ConflictException(
            `Idempotency key "${request.idempotencyKey}" was already used with a different consolidation snapshot.`,
          );
        }
        return {
          ...existing,
          idempotentReplay: true,
        };
      }

      // Execute deterministic HGB §§303–305 / IFRS 10.B86(c) eliminations.
      const {
        proposals,
        driftItems,
        inventoryEliminations,
        totalArApEliminatedMinor,
        totalRevExpEliminatedMinor,
        totalUnrealizedProfitEliminatedMinor,
      } = this.computeEliminations(request, groupCompanyIds, accounts);

      const totalAbsoluteDriftMinor = driftItems.reduce(
        (sum, item) => sum + item.absDifferenceMinor,
        0n,
      );
      const signedDriftMinor = driftItems.reduce(
        (sum, item) => sum + item.fxOrTimingDifferenceMinor,
        0n,
      );
      const suspenseReport: ConsolidationSuspenseReport = {
        toleranceMinor: request.toleranceMinor,
        hasDrift: driftItems.length > 0,
        totalAbsoluteDriftMinor,
        items: driftItems,
      };

      const exceeding = driftItems.filter((item) => !item.withinTolerance);
      if (exceeding.length > 0) {
        throw new UnprocessableEntityException({
          code: 'INTERCOMPANY_DRIFT_EXCEEDS_TOLERANCE',
          message: `Unreconciled intercompany drift exceeds tolerance (${request.toleranceMinor} minor units) for ${exceeding.length} pair(s).`,
          suspenseReport,
        });
      }

      const totalProposalDebitMinor = proposals.reduce(
        (sum, p) => sum + p.totalDebitMinor,
        0n,
      );
      const totalProposalCreditMinor = proposals.reduce(
        (sum, p) => sum + p.totalCreditMinor,
        0n,
      );
      if (totalProposalDebitMinor !== totalProposalCreditMinor) {
        throw new Error(
          `Consolidation invariant violated: run totals unbalanced (debit=${totalProposalDebitMinor}, credit=${totalProposalCreditMinor}).`,
        );
      }

      const runId = `CONSOL-${request.periodEndDate.replace(/-/g, '')}-${requestFingerprint.slice(0, 24)}`;
      const run: ConsolidationEliminationRun = {
        runId,
        tenantId: request.tenantId,
        idempotencyKey: request.idempotencyKey,
        requestFingerprint,
        periodEndDate: request.periodEndDate,
        reportingCurrency: request.reportingCurrency,
        groupCompanyIds,
        status: suspenseReport.hasDrift ? 'ELIMINATED_WITH_SUSPENSE' : 'ELIMINATED',
        toleranceMinor: request.toleranceMinor,
        proposals,
        suspenseReport,
        inventoryEliminations,
        totals: {
          totalProposalDebitMinor,
          totalProposalCreditMinor,
          totalArApEliminatedMinor,
          totalRevExpEliminatedMinor,
          totalUnrealizedProfitEliminatedMinor,
          fxOrTimingDifferenceMinor: signedDriftMinor,
          allProposalsBalanced: proposals.every((p) => p.balanced),
        },
        createdAtIso: new Date().toISOString(),
        idempotentReplay: false,
      };

      return this.repository.saveRun(manager, request.tenantId, run);
    });
  }

  private validateRequest(request: ConsolidationEliminationRequest): {
    groupCompanyIds: string[];
    accounts: ConsolidationEliminationAccounts;
  } {
    if (!request.tenantId || !UUID_RE.test(request.tenantId.trim())) {
      throw new BadRequestException('A valid tenantId UUID is required for consolidation.');
    }
    if (
      !request.idempotencyKey ||
      request.idempotencyKey.trim().length === 0 ||
      request.idempotencyKey.trim().length > 128
    ) {
      throw new BadRequestException('A non-empty idempotencyKey (max 128 chars) is required.');
    }
    if (!request.periodEndDate || parseIsoDateUtcMs(request.periodEndDate) === null) {
      throw new BadRequestException('periodEndDate must be a valid ISO date (YYYY-MM-DD).');
    }
    if (!request.reportingCurrency || !CURRENCY_RE.test(request.reportingCurrency)) {
      throw new BadRequestException('reportingCurrency must be an ISO 4217 3-letter uppercase code.');
    }
    if (request.toleranceMinor < 0n) {
      throw new BadRequestException('toleranceMinor must be non-negative bigint minor units.');
    }

    if (!Array.isArray(request.groupCompanyIds) || request.groupCompanyIds.length === 0) {
      throw new BadRequestException('groupCompanyIds must contain at least two distinct legal entities.');
    }
    const cleanedIds = request.groupCompanyIds.map((id) => (id ?? '').trim());
    if (cleanedIds.some((id) => id.length === 0)) {
      throw new BadRequestException('groupCompanyIds cannot contain empty identifiers.');
    }
    const groupCompanyIds = Array.from(new Set(cleanedIds)).sort(compareAscii);
    if (groupCompanyIds.length < 2) {
      throw new BadRequestException(
        'Consolidation requires at least two distinct sibling companyIds inside the tenant.',
      );
    }
    const companySet = new Set(groupCompanyIds);

    const relationships = request.relationships ?? [];
    for (const rel of relationships) {
      if (rel.tenantId !== request.tenantId) {
        throw new ForbiddenException(
          `Cross-tenant intercompany relationship "${rel.id}" refused.`,
        );
      }
      if (!companySet.has(rel.sellerCompanyId) || !companySet.has(rel.buyerCompanyId)) {
        throw new BadRequestException(
          `Intercompany relationship "${rel.id}" references a company outside groupCompanyIds.`,
        );
      }
      if (rel.sellerCompanyId === rel.buyerCompanyId) {
        throw new BadRequestException(
          `Intercompany relationship "${rel.id}" cannot link a company to itself.`,
        );
      }
      const fromMs = parseIsoDateUtcMs(rel.effectiveFrom);
      if (fromMs === null) {
        throw new BadRequestException(
          `Intercompany relationship "${rel.id}" has invalid effectiveFrom date.`,
        );
      }
      if (rel.effectiveTo) {
        const toMs = parseIsoDateUtcMs(rel.effectiveTo);
        if (toMs === null) {
          throw new BadRequestException(
            `Intercompany relationship "${rel.id}" has invalid effectiveTo date.`,
          );
        }
        if (toMs < fromMs) {
          throw new BadRequestException(
            `Intercompany relationship "${rel.id}" effectiveTo cannot precede effectiveFrom.`,
          );
        }
      }
    }

    for (const line of request.trialBalanceLines) {
      if (line.tenantId !== request.tenantId) {
        throw new ForbiddenException(
          `Cross-tenant trial balance line detected for company "${line.companyId}".`,
        );
      }
      if (!companySet.has(line.companyId)) {
        throw new BadRequestException(
          `Trial balance line references company "${line.companyId}" outside groupCompanyIds.`,
        );
      }
      if (!CURRENCY_RE.test(line.currency)) {
        throw new BadRequestException(
          `Trial balance line has invalid currency code "${line.currency}".`,
        );
      }
      if (line.debitMinor < 0n || line.creditMinor < 0n) {
        throw new BadRequestException(
          `Trial balance line amounts must be non-negative bigint minor units (${line.companyId}/${line.accountCode}).`,
        );
      }
      if (line.accountNature !== 'EXTERNAL') {
        if (!line.counterpartyCompanyId || line.counterpartyCompanyId.trim().length === 0) {
          throw new BadRequestException(
            `Intercompany line (${line.companyId}/${line.accountCode}) requires counterpartyCompanyId.`,
          );
        }
        if (line.counterpartyCompanyId === line.companyId) {
          throw new BadRequestException(
            `Intercompany line (${line.companyId}/${line.accountCode}) cannot reference itself as counterparty.`,
          );
        }
        if (!companySet.has(line.counterpartyCompanyId)) {
          throw new BadRequestException(
            `Intercompany line (${line.companyId}/${line.accountCode}) references counterparty "${line.counterpartyCompanyId}" outside groupCompanyIds.`,
          );
        }
      }
    }

    for (const lot of request.inventoryLots ?? []) {
      if (lot.tenantId !== request.tenantId) {
        throw new ForbiddenException(
          `Cross-tenant intercompany inventory lot "${lot.lotId}" refused.`,
        );
      }
      if (lot.companyId !== lot.buyerCompanyId && lot.companyId !== lot.sellerCompanyId) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" companyId must match either buyerCompanyId or sellerCompanyId.`,
        );
      }
      if (!companySet.has(lot.sellerCompanyId) || !companySet.has(lot.buyerCompanyId)) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" references a company outside groupCompanyIds.`,
        );
      }
      if (lot.sellerCompanyId === lot.buyerCompanyId) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" cannot have identical seller and buyer companies.`,
        );
      }
      if (!CURRENCY_RE.test(lot.currency)) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" has invalid currency code "${lot.currency}".`,
        );
      }
      if (lot.endingInventoryTransferMinor < 0n) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" endingInventoryTransferMinor must be non-negative.`,
        );
      }
      if (lot.marginBps < 0n || lot.marginBps > BPS_DENOMINATOR) {
        throw new BadRequestException(
          `Inventory lot "${lot.lotId}" marginBps must be between 0n and ${BPS_DENOMINATOR}n.`,
        );
      }
    }

    const accounts: ConsolidationEliminationAccounts = {
      ...DEFAULT_CONSOLIDATION_ACCOUNTS,
      ...(request.accounts ?? {}),
    };

    return { groupCompanyIds, accounts };
  }

  private assertRelationshipAuthorized(
    relationships: IntercompanyRelationship[] | undefined,
    sellerCompanyId: string,
    buyerCompanyId: string,
    asOfDate: string,
    requireDirectional: boolean,
  ): void {
    if (!relationships || relationships.length === 0) {
      return;
    }
    const matched = relationships.some((rel) => {
      if (!isRelationshipActiveOn(rel, asOfDate)) {
        return false;
      }
      if (rel.sellerCompanyId === sellerCompanyId && rel.buyerCompanyId === buyerCompanyId) {
        return true;
      }
      if (
        !requireDirectional &&
        rel.sellerCompanyId === buyerCompanyId &&
        rel.buyerCompanyId === sellerCompanyId
      ) {
        return true;
      }
      return false;
    });
    if (!matched) {
      throw new BadRequestException(
        `No active intercompany relationship covers (${sellerCompanyId} -> ${buyerCompanyId}) on ${asOfDate}.`,
      );
    }
  }

  private computeEliminations(
    request: ConsolidationEliminationRequest,
    _groupCompanyIds: string[],
    accounts: ConsolidationEliminationAccounts,
  ): {
    proposals: EliminationJournalProposal[];
    driftItems: IntercompanyDriftItem[];
    inventoryEliminations: UnrealizedInventoryProfitElimination[];
    totalArApEliminatedMinor: bigint;
    totalRevExpEliminatedMinor: bigint;
    totalUnrealizedProfitEliminatedMinor: bigint;
  } {
    const arApBuckets = new Map<string, BilateralPairBucket>();
    const revExpBuckets = new Map<string, BilateralPairBucket>();

    const getBucket = (
      map: Map<string, BilateralPairBucket>,
      key: string,
      companyAId: string,
      companyBId: string,
      currency: string,
      defaultSideAAccountCode: string,
      defaultSideBAccountCode: string,
    ): BilateralPairBucket => {
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          companyAId,
          companyBId,
          currency,
          defaultSideAAccountCode,
          defaultSideBAccountCode,
          sideAAccounts: new Map<string, AccountSubBalance>(),
          sideBAccounts: new Map<string, AccountSubBalance>(),
          sideAMinor: 0n,
          sideBMinor: 0n,
        };
        map.set(key, bucket);
      }
      return bucket;
    };

    for (const line of request.trialBalanceLines) {
      if (line.accountNature === 'EXTERNAL') {
        continue;
      }
      const counterpartyId = line.counterpartyCompanyId!;

      if (line.accountNature === 'IC_RECEIVABLE') {
        // Creditor (A) holds IC receivable from Debtor (B): net debit normal.
        const pairKey = `ARAP:${line.companyId}->${counterpartyId}:${line.currency}`;
        this.assertRelationshipAuthorized(
          request.relationships,
          line.companyId,
          counterpartyId,
          request.periodEndDate,
          false,
        );
        const bucket = getBucket(
          arApBuckets,
          pairKey,
          line.companyId,
          counterpartyId,
          line.currency,
          accounts.icReceivableAccountCode,
          accounts.icPayableAccountCode,
        );
        const delta = line.debitMinor - line.creditMinor;
        addAccountSubBalance(bucket.sideAAccounts, line.accountCode, delta, line);
        bucket.sideAMinor += delta;
      } else if (line.accountNature === 'IC_PAYABLE') {
        // Debtor (B) holds IC payable to Creditor (A): net credit normal.
        const pairKey = `ARAP:${counterpartyId}->${line.companyId}:${line.currency}`;
        this.assertRelationshipAuthorized(
          request.relationships,
          counterpartyId,
          line.companyId,
          request.periodEndDate,
          false,
        );
        const bucket = getBucket(
          arApBuckets,
          pairKey,
          counterpartyId,
          line.companyId,
          line.currency,
          accounts.icReceivableAccountCode,
          accounts.icPayableAccountCode,
        );
        const delta = line.creditMinor - line.debitMinor;
        addAccountSubBalance(bucket.sideBAccounts, line.accountCode, delta, line);
        bucket.sideBMinor += delta;
      } else if (line.accountNature === 'IC_REVENUE') {
        // Seller (A) recognizes IC revenue from Buyer (B): net credit normal.
        const pairKey = `REVEXP:${line.companyId}->${counterpartyId}:${line.currency}`;
        this.assertRelationshipAuthorized(
          request.relationships,
          line.companyId,
          counterpartyId,
          request.periodEndDate,
          true,
        );
        const bucket = getBucket(
          revExpBuckets,
          pairKey,
          line.companyId,
          counterpartyId,
          line.currency,
          accounts.icRevenueAccountCode,
          accounts.icExpenseAccountCode,
        );
        const delta = line.creditMinor - line.debitMinor;
        addAccountSubBalance(bucket.sideAAccounts, line.accountCode, delta, line);
        bucket.sideAMinor += delta;
      } else if (line.accountNature === 'IC_EXPENSE') {
        // Buyer (B) recognizes IC expense from Seller (A): net debit normal.
        const pairKey = `REVEXP:${counterpartyId}->${line.companyId}:${line.currency}`;
        this.assertRelationshipAuthorized(
          request.relationships,
          counterpartyId,
          line.companyId,
          request.periodEndDate,
          true,
        );
        const bucket = getBucket(
          revExpBuckets,
          pairKey,
          counterpartyId,
          line.companyId,
          line.currency,
          accounts.icRevenueAccountCode,
          accounts.icExpenseAccountCode,
        );
        const delta = line.debitMinor - line.creditMinor;
        addAccountSubBalance(bucket.sideBAccounts, line.accountCode, delta, line);
        bucket.sideBMinor += delta;
      }
    }

    const proposals: EliminationJournalProposal[] = [];
    const driftItems: IntercompanyDriftItem[] = [];
    let totalArApEliminatedMinor = 0n;
    let totalRevExpEliminatedMinor = 0n;

    // 1. HGB §303 — Intercompany Receivables & Payables Elimination
    for (const pairKey of Array.from(arApBuckets.keys()).sort(compareAscii)) {
      const b = arApBuckets.get(pairKey)!;
      if (b.sideAMinor === 0n && b.sideBMinor === 0n) {
        continue;
      }
      const signedMatched = computeSignedMatched(b.sideAMinor, b.sideBMinor);
      const absMatched = absBigInt(signedMatched);
      const deltaMinor = b.sideAMinor - b.sideBMinor;
      const absDeltaMinor = absBigInt(deltaMinor);
      const sideAAccountSummary = summarizeAccountCodes(
        b.sideAAccounts,
        b.defaultSideAAccountCode,
      );
      const sideBAccountSummary = summarizeAccountCodes(
        b.sideBAccounts,
        b.defaultSideBAccountCode,
      );
      const allocA = allocateSideSubBalances(b.sideAAccounts, signedMatched);
      const allocB = allocateSideSubBalances(b.sideBAccounts, signedMatched);

      if (signedMatched !== 0n) {
        const lines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>> = [];
        for (const entry of allocB.matched) {
          pushSignedLine(
            lines,
            {
              tenantId: request.tenantId,
              companyId: b.companyBId,
              counterpartyCompanyId: b.companyAId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Payable',
              currency: b.currency,
              memo: `HGB §303 IC payable elimination vs ${b.companyAId}`,
            },
            entry.amountMinor,
            'DEBIT',
          );
        }
        for (const entry of allocA.matched) {
          pushSignedLine(
            lines,
            {
              tenantId: request.tenantId,
              companyId: b.companyAId,
              counterpartyCompanyId: b.companyBId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Receivable',
              currency: b.currency,
              memo: `HGB §303 IC receivable elimination vs ${b.companyBId}`,
            },
            entry.amountMinor,
            'CREDIT',
          );
        }
        proposals.push(
          makeProposal(
            `ELIM-${pairKey}`,
            'HGB_303_AR_AP',
            pairKey,
            b.companyAId,
            b.companyBId,
            b.currency,
            request.periodEndDate,
            `HGB §303 / IFRS 10.B86(c) AR/AP elimination (${b.companyAId} <-> ${b.companyBId})`,
            lines,
          ),
        );
        totalArApEliminatedMinor += absMatched;
      }

      if (deltaMinor !== 0n) {
        const withinTolerance = absDeltaMinor <= request.toleranceMinor;
        driftItems.push({
          pairKey,
          category: 'HGB_303_AR_AP',
          companyAId: b.companyAId,
          companyBId: b.companyBId,
          currency: b.currency,
          sideAAccountCode: sideAAccountSummary,
          sideBAccountCode: sideBAccountSummary,
          sideAMinor: b.sideAMinor,
          sideBMinor: b.sideBMinor,
          eliminatedMinor: absMatched,
          fxOrTimingDifferenceMinor: deltaMinor,
          absDifferenceMinor: absDeltaMinor,
          withinTolerance,
          suspenseAccountCode: accounts.icDriftSuspenseAccountCode,
        });

        const suspenseLines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>> = [];
        for (const entry of allocB.remainders) {
          pushSignedLine(
            suspenseLines,
            {
              tenantId: request.tenantId,
              companyId: b.companyBId,
              counterpartyCompanyId: b.companyAId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Payable',
              currency: b.currency,
              memo: `Unreconciled IC payable tail cleared to suspense (${pairKey})`,
            },
            entry.amountMinor,
            'DEBIT',
          );
        }
        for (const entry of allocA.remainders) {
          pushSignedLine(
            suspenseLines,
            {
              tenantId: request.tenantId,
              companyId: b.companyAId,
              counterpartyCompanyId: b.companyBId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Receivable',
              currency: b.currency,
              memo: `Unreconciled IC receivable tail cleared to suspense (${pairKey})`,
            },
            entry.amountMinor,
            'CREDIT',
          );
        }
        pushSignedLine(
          suspenseLines,
          {
            tenantId: request.tenantId,
            companyId: b.companyAId,
            counterpartyCompanyId: b.companyBId,
            accountCode: accounts.icDriftSuspenseAccountCode,
            accountName: 'Consolidation FX / Timing Difference Suspense',
            currency: b.currency,
            memo: `FX or timing difference suspense (${pairKey})`,
          },
          deltaMinor,
          'DEBIT',
        );
        proposals.push(
          makeProposal(
            `SUSP-${pairKey}`,
            'FX_TIMING_SUSPENSE',
            pairKey,
            b.companyAId,
            b.companyBId,
            b.currency,
            request.periodEndDate,
            `FX/timing suspense reclassification for ${pairKey}`,
            suspenseLines,
          ),
        );
      }
    }

    // 2. HGB §305 — Intercompany Revenue & Expense Elimination
    for (const pairKey of Array.from(revExpBuckets.keys()).sort(compareAscii)) {
      const b = revExpBuckets.get(pairKey)!;
      if (b.sideAMinor === 0n && b.sideBMinor === 0n) {
        continue;
      }
      const signedMatched = computeSignedMatched(b.sideAMinor, b.sideBMinor);
      const absMatched = absBigInt(signedMatched);
      const deltaMinor = b.sideAMinor - b.sideBMinor;
      const absDeltaMinor = absBigInt(deltaMinor);
      const sideAAccountSummary = summarizeAccountCodes(
        b.sideAAccounts,
        b.defaultSideAAccountCode,
      );
      const sideBAccountSummary = summarizeAccountCodes(
        b.sideBAccounts,
        b.defaultSideBAccountCode,
      );
      const allocA = allocateSideSubBalances(b.sideAAccounts, signedMatched);
      const allocB = allocateSideSubBalances(b.sideBAccounts, signedMatched);

      if (signedMatched !== 0n) {
        const lines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>> = [];
        for (const entry of allocA.matched) {
          pushSignedLine(
            lines,
            {
              tenantId: request.tenantId,
              companyId: b.companyAId,
              counterpartyCompanyId: b.companyBId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Revenue',
              currency: b.currency,
              memo: `HGB §305 IC revenue elimination vs ${b.companyBId}`,
            },
            entry.amountMinor,
            'DEBIT',
          );
        }
        for (const entry of allocB.matched) {
          pushSignedLine(
            lines,
            {
              tenantId: request.tenantId,
              companyId: b.companyBId,
              counterpartyCompanyId: b.companyAId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Expense',
              currency: b.currency,
              memo: `HGB §305 IC expense elimination vs ${b.companyAId}`,
            },
            entry.amountMinor,
            'CREDIT',
          );
        }
        proposals.push(
          makeProposal(
            `ELIM-${pairKey}`,
            'HGB_305_REV_EXP',
            pairKey,
            b.companyAId,
            b.companyBId,
            b.currency,
            request.periodEndDate,
            `HGB §305 / IFRS 10.B86(c) revenue/expense elimination (${b.companyAId} -> ${b.companyBId})`,
            lines,
          ),
        );
        totalRevExpEliminatedMinor += absMatched;
      }

      if (deltaMinor !== 0n) {
        const withinTolerance = absDeltaMinor <= request.toleranceMinor;
        driftItems.push({
          pairKey,
          category: 'HGB_305_REV_EXP',
          companyAId: b.companyAId,
          companyBId: b.companyBId,
          currency: b.currency,
          sideAAccountCode: sideAAccountSummary,
          sideBAccountCode: sideBAccountSummary,
          sideAMinor: b.sideAMinor,
          sideBMinor: b.sideBMinor,
          eliminatedMinor: absMatched,
          fxOrTimingDifferenceMinor: deltaMinor,
          absDifferenceMinor: absDeltaMinor,
          withinTolerance,
          suspenseAccountCode: accounts.icDriftSuspenseAccountCode,
        });

        const suspenseLines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>> = [];
        for (const entry of allocA.remainders) {
          pushSignedLine(
            suspenseLines,
            {
              tenantId: request.tenantId,
              companyId: b.companyAId,
              counterpartyCompanyId: b.companyBId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Revenue',
              currency: b.currency,
              memo: `Unreconciled IC revenue tail cleared to suspense (${pairKey})`,
            },
            entry.amountMinor,
            'DEBIT',
          );
        }
        for (const entry of allocB.remainders) {
          pushSignedLine(
            suspenseLines,
            {
              tenantId: request.tenantId,
              companyId: b.companyBId,
              counterpartyCompanyId: b.companyAId,
              anchor: entry.anchor,
              accountCode: entry.accountCode,
              accountName: 'Intercompany Expense',
              currency: b.currency,
              memo: `Unreconciled IC expense tail cleared to suspense (${pairKey})`,
            },
            entry.amountMinor,
            'CREDIT',
          );
        }
        pushSignedLine(
          suspenseLines,
          {
            tenantId: request.tenantId,
            companyId: b.companyAId,
            counterpartyCompanyId: b.companyBId,
            accountCode: accounts.icDriftSuspenseAccountCode,
            accountName: 'Consolidation FX / Timing Difference Suspense',
            currency: b.currency,
            memo: `FX or timing difference suspense (${pairKey})`,
          },
          deltaMinor,
          'CREDIT',
        );
        proposals.push(
          makeProposal(
            `SUSP-${pairKey}`,
            'FX_TIMING_SUSPENSE',
            pairKey,
            b.companyAId,
            b.companyBId,
            b.currency,
            request.periodEndDate,
            `FX/timing suspense reclassification for ${pairKey}`,
            suspenseLines,
          ),
        );
      }
    }

    // 3. HGB §304 — Unrealized Intercompany Inventory Profit Elimination (pure bigint BPS)
    const sortedLots = [...(request.inventoryLots ?? [])].sort((a, b) =>
      compareAscii(a.lotId, b.lotId),
    );
    const inventoryEliminations: UnrealizedInventoryProfitElimination[] = [];
    let totalUnrealizedProfitEliminatedMinor = 0n;

    for (const lot of sortedLots) {
      this.assertRelationshipAuthorized(
        request.relationships,
        lot.sellerCompanyId,
        lot.buyerCompanyId,
        request.periodEndDate,
        true,
      );
      const unrealizedProfitMinor = this.computeUnrealizedProfitMinor(lot);
      inventoryEliminations.push({
        lotId: lot.lotId,
        sellerCompanyId: lot.sellerCompanyId,
        buyerCompanyId: lot.buyerCompanyId,
        currency: lot.currency,
        endingInventoryTransferMinor: lot.endingInventoryTransferMinor,
        marginBps: lot.marginBps,
        unrealizedProfitMinor,
      });

      if (unrealizedProfitMinor > 0n) {
        const pairKey = `INV:${lot.sellerCompanyId}->${lot.buyerCompanyId}:${lot.lotId}`;
        const anchor: BilateralDimensionAnchor = {
          branchId: lot.branchId ?? null,
          costCenter1: lot.costCenter1 ?? null,
          costCenter2: lot.costCenter2 ?? null,
        };
        const invAccount = lot.inventoryAccountCode ?? accounts.icInventoryAccountCode;
        const cogsAccount = lot.cogsAccountCode ?? accounts.icCogsAccountCode;
        const lines: Array<Omit<EliminationJournalProposalLine, 'lineNumber'>> = [
          {
            tenantId: request.tenantId,
            companyId: lot.sellerCompanyId,
            counterpartyCompanyId: lot.buyerCompanyId,
            branchId: anchor.branchId,
            costCenter1: anchor.costCenter1,
            costCenter2: anchor.costCenter2,
            accountCode: cogsAccount,
            accountName: 'Cost of Goods Sold (Unrealized IC Profit)',
            debitMinor: unrealizedProfitMinor,
            creditMinor: 0n,
            currency: lot.currency,
            memo: `HGB §304 unrealized profit elimination for lot ${lot.lotId}`,
          },
          {
            tenantId: request.tenantId,
            companyId: lot.buyerCompanyId,
            counterpartyCompanyId: lot.sellerCompanyId,
            branchId: anchor.branchId,
            costCenter1: anchor.costCenter1,
            costCenter2: anchor.costCenter2,
            accountCode: invAccount,
            accountName: 'Inventory (Intercompany Margin Elimination)',
            debitMinor: 0n,
            creditMinor: unrealizedProfitMinor,
            currency: lot.currency,
            memo: `HGB §304 ending inventory write-down for lot ${lot.lotId}`,
          },
        ];
        proposals.push(
          makeProposal(
            `ELIM-${pairKey}`,
            'HGB_304_UNREALIZED_INVENTORY_PROFIT',
            pairKey,
            lot.sellerCompanyId,
            lot.buyerCompanyId,
            lot.currency,
            request.periodEndDate,
            `HGB §304 / IFRS 10.B86(c) unrealized inventory profit elimination (${lot.lotId})`,
            lines,
          ),
        );
        totalUnrealizedProfitEliminatedMinor += unrealizedProfitMinor;
      }
    }

    return {
      proposals,
      driftItems,
      inventoryEliminations,
      totalArApEliminatedMinor,
      totalRevExpEliminatedMinor,
      totalUnrealizedProfitEliminatedMinor,
    };
  }

  /**
   * Computes unrealized intercompany inventory profit in exact `bigint` minor units
   * using half-up integer rounding over basis points (`BPS_DENOMINATOR = 10_000n`).
   */
  computeUnrealizedProfitMinor(lot: IntercompanyInventoryLot): bigint {
    if (lot.endingInventoryTransferMinor < 0n) {
      throw new BadRequestException(
        `Inventory lot "${lot.lotId}" endingInventoryTransferMinor must be non-negative.`,
      );
    }
    if (lot.marginBps < 0n || lot.marginBps > BPS_DENOMINATOR) {
      throw new BadRequestException(
        `Inventory lot "${lot.lotId}" marginBps must be between 0n and ${BPS_DENOMINATOR}n.`,
      );
    }
    return roundMinorHalfUp(
      lot.endingInventoryTransferMinor * lot.marginBps,
      BPS_DENOMINATOR,
    );
  }

  private computeRequestFingerprint(
    request: ConsolidationEliminationRequest,
    groupCompanyIds: string[],
    accounts: ConsolidationEliminationAccounts,
  ): string {
    const sortedLines = [...request.trialBalanceLines].sort((a, b) =>
      compareAscii(
        `${a.companyId}|${a.accountNature}|${a.accountCode}|${a.counterpartyCompanyId ?? ''}|${a.currency}|${a.branchId ?? ''}|${a.costCenter1 ?? ''}|${a.costCenter2 ?? ''}|${a.debitMinor}|${a.creditMinor}`,
        `${b.companyId}|${b.accountNature}|${b.accountCode}|${b.counterpartyCompanyId ?? ''}|${b.currency}|${b.branchId ?? ''}|${b.costCenter1 ?? ''}|${b.costCenter2 ?? ''}|${b.debitMinor}|${b.creditMinor}`,
      ),
    );
    const sortedLots = [...(request.inventoryLots ?? [])].sort((a, b) =>
      compareAscii(a.lotId, b.lotId),
    );
    const sortedRelationships = [...(request.relationships ?? [])].sort((a, b) =>
      compareAscii(a.id, b.id),
    );
    const snapshot = {
      tenantId: request.tenantId,
      groupCompanyIds,
      periodEndDate: request.periodEndDate,
      reportingCurrency: request.reportingCurrency,
      toleranceMinor: request.toleranceMinor,
      accounts,
      relationships: sortedRelationships,
      trialBalanceLines: sortedLines,
      inventoryLots: sortedLots,
    };
    return createHash('sha256').update(stableStringify(snapshot)).digest('hex');
  }
}
