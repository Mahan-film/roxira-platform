import { EntityManager } from 'typeorm';

/**
 * Multi-Entity Hierarchy & Intercompany Elimination Types (HGB §§303–305, IFRS 10.B86(c)).
 *
 * Strictly separates:
 * - `tenantId`: PostgreSQL RLS security boundary (`app.tenant_id`).
 * - `companyId`: legal entity inside the tenant (`legal_entities.id`).
 * - `branchId`: operating branch (`fin_journal_entry_lines.branch_id`).
 * - `costCenter1` (`KOST1`) / `costCenter2` (`KOST2`): analytic cost-center dimensions.
 *
 * All monetary amounts are strictly `bigint` integer minor units. Zero floating-point math.
 */

export const BPS_DENOMINATOR = 10_000n;

export const CONSOLIDATION_REPOSITORY = Symbol('CONSOLIDATION_REPOSITORY');

export interface ConsolidationEliminationAccounts {
  icReceivableAccountCode: string;
  icPayableAccountCode: string;
  icRevenueAccountCode: string;
  icExpenseAccountCode: string;
  icInventoryAccountCode: string;
  icCogsAccountCode: string;
  icDriftSuspenseAccountCode: string;
}

export const DEFAULT_CONSOLIDATION_ACCOUNTS: ConsolidationEliminationAccounts = {
  icReceivableAccountCode: '1150',
  icPayableAccountCode: '2150',
  icRevenueAccountCode: '4100',
  icExpenseAccountCode: '6100',
  icInventoryAccountCode: '1300',
  icCogsAccountCode: '5100',
  icDriftSuspenseAccountCode: '1999',
};

/**
 * Canonical hierarchy key keeping the RLS security boundary (`tenantId`) distinct
 * from the legal entity (`companyId`), operating branch (`branchId`), and analytic
 * cost-center hooks (`KOST1` / `KOST2`).
 */
export interface EntityHierarchyRef {
  /** RLS security boundary (`app.tenant_id`). */
  tenantId: string;
  /** Legal entity identifier within the tenant (`legal_entities.id`). */
  companyId: string;
  /** Operating branch identifier (`fin_journal_entry_lines.branch_id`). */
  branchId?: string | null;
  /** Primary cost-center dimension (`KOST1`). */
  costCenter1?: string | null;
  /** Secondary cost-object dimension (`KOST2`). */
  costCenter2?: string | null;
}

export interface CompanyTenantRecord {
  tenantId: string;
  companyId: string;
  code: string;
  name: string;
  functionalCurrency: string;
  active: boolean;
  parentCompanyId?: string | null;
}

export type IntercompanyRelationshipType =
  | 'PARENT_SUBSIDIARY'
  | 'SISTER_ENTITY'
  | 'BRANCH_TO_BRANCH';

export interface IntercompanyRelationship {
  id: string;
  tenantId: string;
  sellerCompanyId: string;
  buyerCompanyId: string;
  relationshipType: IntercompanyRelationshipType;
  /** Inclusive ISO date `YYYY-MM-DD`. */
  effectiveFrom: string;
  /** Optional inclusive ISO date `YYYY-MM-DD`. */
  effectiveTo?: string | null;
  defaultReceivableAccountCode?: string;
  defaultPayableAccountCode?: string;
  defaultRevenueAccountCode?: string;
  defaultExpenseAccountCode?: string;
  active: boolean;
}

export type TrialBalanceAccountNature =
  | 'IC_RECEIVABLE'
  | 'IC_PAYABLE'
  | 'IC_REVENUE'
  | 'IC_EXPENSE'
  | 'EXTERNAL';

export interface EntityTrialBalanceLine extends EntityHierarchyRef {
  accountCode: string;
  accountName?: string;
  accountNature: TrialBalanceAccountNature;
  /** ISO 4217 currency code (e.g. `EUR`, `USD`). */
  currency: string;
  /** Non-negative integer minor units. */
  debitMinor: bigint;
  /** Non-negative integer minor units. */
  creditMinor: bigint;
  /** Sibling `companyId` within the same `tenantId` for bilateral matching. */
  counterpartyCompanyId?: string;
}

export interface IntercompanyInventoryLot extends EntityHierarchyRef {
  lotId: string;
  sellerCompanyId: string;
  buyerCompanyId: string;
  /** ISO 4217 currency code. */
  currency: string;
  /** Remaining unsold ending inventory valued at the intercompany transfer price (minor units). */
  endingInventoryTransferMinor: bigint;
  /** Seller's embedded gross margin in basis points (`0n` to `10_000n`). */
  marginBps: bigint;
  inventoryAccountCode?: string;
  cogsAccountCode?: string;
}

export type EliminationCategory =
  | 'HGB_303_AR_AP'
  | 'HGB_305_REV_EXP'
  | 'HGB_304_UNREALIZED_INVENTORY_PROFIT'
  | 'FX_TIMING_SUSPENSE';

export interface EliminationJournalProposalLine extends EntityHierarchyRef {
  lineNumber: number;
  counterpartyCompanyId?: string;
  accountCode: string;
  accountName: string;
  debitMinor: bigint;
  creditMinor: bigint;
  currency: string;
  memo: string;
}

export interface EliminationJournalProposal {
  proposalId: string;
  category: EliminationCategory;
  pairKey: string;
  companyAId: string;
  companyBId: string;
  currency: string;
  postingDate: string;
  description: string;
  appendOnly: true;
  lines: EliminationJournalProposalLine[];
  totalDebitMinor: bigint;
  totalCreditMinor: bigint;
  balanced: boolean;
}

export interface IntercompanyDriftItem {
  pairKey: string;
  category: 'HGB_303_AR_AP' | 'HGB_305_REV_EXP';
  companyAId: string;
  companyBId: string;
  currency: string;
  sideAAccountCode: string;
  sideBAccountCode: string;
  sideAMinor: bigint;
  sideBMinor: bigint;
  eliminatedMinor: bigint;
  /** Signed difference (`sideAMinor - sideBMinor`) flagged as FX or timing difference. */
  fxOrTimingDifferenceMinor: bigint;
  absDifferenceMinor: bigint;
  withinTolerance: boolean;
  suspenseAccountCode: string;
}

export interface ConsolidationSuspenseReport {
  toleranceMinor: bigint;
  hasDrift: boolean;
  totalAbsoluteDriftMinor: bigint;
  items: IntercompanyDriftItem[];
}

export interface UnrealizedInventoryProfitElimination {
  lotId: string;
  sellerCompanyId: string;
  buyerCompanyId: string;
  currency: string;
  endingInventoryTransferMinor: bigint;
  marginBps: bigint;
  unrealizedProfitMinor: bigint;
}

export interface ConsolidationEliminationRequest {
  /** RLS security boundary (`app.tenant_id`). Must be a valid UUID. */
  tenantId: string;
  /** Participating sibling legal entities belonging strictly to `tenantId`. */
  groupCompanyIds: string[];
  /** Reporting cutoff date (`YYYY-MM-DD`). */
  periodEndDate: string;
  /** ISO 4217 group reporting currency code. */
  reportingCurrency: string;
  /** Idempotency key; same key with divergent snapshot throws HTTP 409 ConflictException. */
  idempotencyKey: string;
  /** Maximum permitted absolute bilateral drift per pair (minor units, `>= 0n`). */
  toleranceMinor: bigint;
  /** Optional active intercompany relationship registry; when supplied, pairs are validated against it. */
  relationships?: IntercompanyRelationship[];
  trialBalanceLines: EntityTrialBalanceLine[];
  inventoryLots?: IntercompanyInventoryLot[];
  accounts?: Partial<ConsolidationEliminationAccounts>;
  requestedByUserId?: string;
}

export type ConsolidationRunStatus = 'ELIMINATED' | 'ELIMINATED_WITH_SUSPENSE';

export interface ConsolidationEliminationTotals {
  totalProposalDebitMinor: bigint;
  totalProposalCreditMinor: bigint;
  totalArApEliminatedMinor: bigint;
  totalRevExpEliminatedMinor: bigint;
  totalUnrealizedProfitEliminatedMinor: bigint;
  /** Signed sum of all FX/timing differences across bilateral pairs. */
  fxOrTimingDifferenceMinor: bigint;
  allProposalsBalanced: boolean;
}

export interface ConsolidationEliminationRun {
  runId: string;
  tenantId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  periodEndDate: string;
  reportingCurrency: string;
  groupCompanyIds: string[];
  status: ConsolidationRunStatus;
  toleranceMinor: bigint;
  proposals: EliminationJournalProposal[];
  suspenseReport: ConsolidationSuspenseReport;
  inventoryEliminations: UnrealizedInventoryProfitElimination[];
  totals: ConsolidationEliminationTotals;
  createdAtIso: string;
  idempotentReplay?: boolean;
}

/**
 * Persistence port executed strictly inside `TenantScope.run(tenantId, async (manager) => ...)`.
 * Keeps the consolidation engine independent of unmigrated tables.
 */
export interface ConsolidationRepositoryPort {
  findCompaniesInTenant(
    manager: EntityManager,
    tenantId: string,
    companyIds: string[],
  ): Promise<CompanyTenantRecord[]>;

  findRunByIdempotencyKey(
    manager: EntityManager,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ConsolidationEliminationRun | null>;

  saveRun(
    manager: EntityManager,
    tenantId: string,
    run: ConsolidationEliminationRun,
  ): Promise<ConsolidationEliminationRun>;
}
