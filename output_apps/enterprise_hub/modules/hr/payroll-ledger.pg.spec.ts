/**
 * #1473 S9: a monthly payroll posts ONE balanced voucher on the REAL ledger. Unlike payroll.pg.spec.ts
 * (accounting faked), this wires the real AccountingService and PostingRulesService on PostgreSQL as
 * role roxira_app (NOSUPERUSER NOBYPASSRLS, FORCE RLS) with the iran-trading chart. Skipped unless
 * ROXIRA_TEST_PG_HOST is set; each run creates and drops its own database.
 *
 *   ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=55441 npx jest modules/hr/payroll-ledger.pg.spec.ts
 */
import 'reflect-metadata';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { AuditService } from '../access/services/audit.service';
import { fromDb, toMinor } from '../accounting/money';
import { AccountingRepository } from '../accounting/repositories/accounting.repository';
import { AccountingService } from '../accounting/services/accounting.service';
import { ChartTemplateService } from '../accounting/services/chart-template.service';
import { CurrencyService } from '../currency/services/currency.service';
import { PostingRulesRepository } from '../posting_rules/repositories/posting-rules.repository';
import { PostingRulesService } from '../posting_rules/services/posting-rules.service';
import { PAYROLL_RUN_ACCOUNTS, PAYROLL_RUN_ENTRY_PREFIX } from './constants/hr.constants';
import { EmployeeEntity } from './entities/employee.entity';
import { EmploymentContractEntity } from './entities/employment-contract.entity';
import { Gender, MaritalStatus, PayrollRunStatus } from './enums/hr.enum';
import { HrRepository } from './repositories/hr.repository';
import { HrService } from './services/hr.service';
import { PayrollRunService } from './services/payroll-run.service';
import { StatutoryRepository } from './statutory/statutory.repository';
import { StatutoryService } from './statutory/statutory.service';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
  TEST_T1 as T1,
  TEST_T2 as T2,
} from '../../test/support/test-pg';
import { noopDimensionService } from '../accounting/testing/noop-dimension-service';

const M = 1_000_000;
const ENTRY_NUMBER = `${PAYROLL_RUN_ENTRY_PREFIX}-140501`;

describePg('payroll voucher on the real ledger (PostgreSQL)', () => {
  let testDb: TestDatabaseContext;
  let accounting: AccountingService;
  let runs: PayrollRunService;
  let posted: Awaited<ReturnType<PayrollRunService['postRun']>>;

  const sumMinor = (values: Array<number | string | null | undefined>): bigint =>
    values.reduce<bigint>((total, value) => total + toMinor(value ?? 0), 0n);

  const lineRows = async (entryId: number) =>
    (
      await testDb.rawQuery(
        `SELECT a.code, l.debit, l.credit FROM fin_journal_entry_lines l
           JOIN fin_chart_of_accounts a ON a.id = l.account_id
          WHERE l.journal_entry_id = $1 ORDER BY l.id`,
        [entryId],
      )
    ).map((row: { code: string; debit: string; credit: string }) => ({
      code: row.code,
      debit: fromDb(row.debit),
      credit: fromDb(row.credit),
    }));

  beforeAll(async () => {
    testDb = await createTestDatabase('payroll_ledger');
    const repository = new HrRepository(testDb.scope, testDb.app);
    // Only reached via AccountingService.toBaseCurrency, which fills the display-only base totals of an
    // entry DTO (IRR -> IRR is identity). The ledger lines and balances asserted below are read from the
    // database as bigint minor units and never pass through this stub.
    const currency = { convert: (v: number) => v, round: (v: number) => v } as unknown as CurrencyService; // money-ok: identity stub, display-only base totals
    const accountingRepository = new AccountingRepository(testDb.scope);
    accounting = new AccountingService(accountingRepository, currency, undefined, undefined, noopDimensionService);
    const statutory = new StatutoryService(
      new StatutoryRepository(testDb.scope),
      { record: async () => undefined } as unknown as AuditService,
    );
    const postingRules = new PostingRulesService(new PostingRulesRepository(testDb.scope), accounting);
    const hr = new HrService(repository, accounting, statutory, postingRules);
    runs = new PayrollRunService(repository, hr, accounting, statutory, postingRules);

    const templates = new ChartTemplateService(accountingRepository);
    await templates.apply(T1, 'iran-trading');
    await templates.apply(T2, 'iran-trading');

    const now = new Date();
    const fixtures = [
      { number: 'E1', first: 'مریم', last: 'کریمی', nid: '0012345679', ins: '12345678', base: 900 * M, housing: 30 * M, food: 22 * M },
      { number: 'E2', first: 'علی', last: 'رضایی', nid: '0084575948', ins: '87654321', base: 450 * M, housing: 20 * M, food: 10 * M },
    ];
    for (const f of fixtures) {
      const employee = await testDb.owner.getRepository(EmployeeEntity).save({
        tenantId: T1,
        employeeNumber: f.number,
        firstName: f.first,
        lastName: f.last,
        nationalId: f.nid,
        gender: Gender.FEMALE,
        mobile: '09120000000',
        jobTitle: 'کارمند',
        department: 'مالی',
        maritalStatus: MaritalStatus.SINGLE,
        hireDate: '2026-03-21',
        insuranceNumber: f.ins,
        createdAt: now,
      });
      await testDb.owner.getRepository(EmploymentContractEntity).save({
        tenantId: T1,
        contractNumber: `C-${f.number}`,
        employeeId: employee.id,
        startDate: '2026-03-21',
        jobTitle: 'کارمند',
        department: 'مالی',
        baseSalary: f.base,
        housingAllowance: f.housing,
        foodAllowance: f.food,
        childAllowance: 0,
        insuranceRate: 0.07,
        createdAt: now,
        updatedAt: now,
      } as Partial<EmploymentContractEntity>);
    }
  }, 180_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('posts one POSTED, balanced voucher whose account lines carry the exact payroll amounts', async () => {
    const draft = await runs.createOrRecalculate(T1, { periodYear: 1405, periodMonth: 1 });
    expect(draft.employeeCount).toBe(2);
    expect(draft.status).toBe(PayrollRunStatus.DRAFT);
    const slips = draft.payslips;
    expect(slips).toHaveLength(2);

    posted = await runs.postRun(T1, draft.id);
    expect(posted.status).toBe(PayrollRunStatus.POSTED);
    expect(posted.journalEntryNumber).toBe(ENTRY_NUMBER);
    expect(posted.journalEntryId).toBeGreaterThan(0);
    const entryId = posted.journalEntryId as number;

    // The voucher itself is POSTED (not a draft / temporary).
    const [entry] = await testDb.rawQuery(
      `SELECT status, entry_number FROM fin_journal_entries WHERE id = $1 AND tenant_id = $2`,
      [entryId, T1],
    );
    expect(entry.status).toBe('POSTED');
    expect(entry.entry_number).toBe(ENTRY_NUMBER);

    // Expected amounts come from the per-employee payslips, not from the run header the voucher uses.
    const gross = sumMinor(slips.map((s) => s.grossPay));
    const employeeInsurance = sumMinor(slips.map((s) => s.insuranceDeduction));
    const employerCost =
      sumMinor(slips.map((s) => s.employerInsurance)) + sumMinor(slips.map((s) => s.unemploymentInsurance));
    const tax = sumMinor(slips.map((s) => s.incomeTax));
    const other = sumMinor(slips.map((s) => s.otherDeductions));
    const net = sumMinor(slips.map((s) => s.netPay));
    expect(gross).toBeGreaterThan(0n);
    expect(net).toBeGreaterThan(0n);
    expect(gross - employeeInsurance - tax - other).toBe(net);
    // The run header agrees with the payslips.
    expect(toMinor(posted.totalGross)).toBe(gross);
    expect(toMinor(posted.totalNet)).toBe(net);

    const A = PAYROLL_RUN_ACCOUNTS;
    // The product posts employee + employer insurance as ONE credit to a single account
    // (insurancePayable, 2030); there is no separate employer-insurance payable, so one line is correct.
    const expected = [
      { code: A.salaryExpense.code, debit: gross, credit: 0n },
      { code: A.employerInsuranceExpense.code, debit: employerCost, credit: 0n },
      { code: A.insurancePayable.code, debit: 0n, credit: employeeInsurance + employerCost },
      { code: A.wageTaxPayable.code, debit: 0n, credit: tax },
      { code: A.otherDeductionsPayable.code, debit: 0n, credit: other },
      { code: A.salariesPayable.code, debit: 0n, credit: net },
    ].filter((line) => !(line.code === A.otherDeductionsPayable.code && other === 0n));
    // The fixture has no other deductions, so that is the only line the voucher may omit.
    expect(other).toBe(0n);
    const lines = await lineRows(entryId);
    expect(lines).toEqual(expected);

    // Balanced in integer minor units, no tolerance.
    const debit = lines.reduce((t, l) => t + l.debit, 0n);
    const credit = lines.reduce((t, l) => t + l.credit, 0n);
    expect(debit).toBe(credit);
    expect(debit).toBe(gross + employerCost);

    // The expense ledger balance moved by exactly the debited amount.
    const [expense] = await testDb.rawQuery(
      `SELECT balance FROM fin_chart_of_accounts WHERE tenant_id = $1 AND code = $2`,
      [T1, A.salaryExpense.code],
    );
    expect(fromDb(expense.balance)).toBe(gross);
  });

  it('hides the voucher from another tenant under roxira_app RLS', async () => {
    const [roleRow] = await testDb.app.query(
      `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRow.current_user).toBe('roxira_app');
    expect(roleRow.rolsuper).toBe(false);
    expect(roleRow.rolbypassrls).toBe(false);

    const asT1 = await testDb.scope.run(T1, (m) =>
      m.query(`SELECT id FROM fin_journal_entries WHERE entry_number = $1`, [ENTRY_NUMBER]),
    );
    expect(asT1).toHaveLength(1);
    const asT2 = await testDb.scope.run(T2, (m) =>
      m.query(`SELECT id FROM fin_journal_entries WHERE entry_number = $1`, [ENTRY_NUMBER]),
    );
    expect(asT2).toHaveLength(0);
    const linesAsT2 = await testDb.scope.run(T2, (m) =>
      m.query(`SELECT id FROM fin_journal_entry_lines WHERE journal_entry_id = $1`, [posted.journalEntryId]),
    );
    expect(linesAsT2).toHaveLength(0);
    expect(await accounting.findJournalEntryByNumber(T2, ENTRY_NUMBER)).toBeNull();
    await expect(runs.findRun(T2, posted.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a second payroll for the same period and posts no second voucher', async () => {
    // Re-posting the posted run: 409.
    await expect(runs.postRun(T1, posted.id)).rejects.toBeInstanceOf(ConflictException);
    // Recalculating the posted period: 409.
    await expect(runs.createOrRecalculate(T1, { periodYear: 1405, periodMonth: 1 })).rejects.toBeInstanceOf(
      ConflictException,
    );
    const [vouchers] = await testDb.rawQuery(
      `SELECT COUNT(*)::int AS n FROM fin_journal_entries WHERE tenant_id = $1 AND entry_number = $2`,
      [T1, ENTRY_NUMBER],
    );
    expect(vouchers.n).toBe(1);
    const [sources] = await testDb.rawQuery(
      `SELECT COUNT(*)::int AS n FROM fin_posting_sources WHERE tenant_id = $1 AND doc_type = 'payroll.run'`,
      [T1],
    );
    expect(sources.n).toBe(1);
  });

  it('renders the payslip PDF of the posted run through the real service', async () => {
    const pdf = await runs.payslipsPdf(T1, posted.id);
    expect(pdf.filename).toBe('payslips-140501.pdf');
    expect(pdf.body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.body.length).toBeGreaterThan(1000);
    // Net-pay text is not asserted: the PDF embeds Persian glyphs, and extracting them would need a
    // new PDF-parsing dependency.
    await expect(runs.payslipsPdf(T2, posted.id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
