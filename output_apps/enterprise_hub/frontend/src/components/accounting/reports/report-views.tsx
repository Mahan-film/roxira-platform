"use client";

import type { MoneyUnit } from "@/lib/fa-format";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UNIT_SUFFIX, formatJalaliDate, formatReportMoney } from "@/lib/fa-format";
import { useMoneyUnit } from "@/lib/money-unit";
import {
  TRIAL_BALANCE_GROUP_LABELS,
  type AccountingAgeingBucket,
  type AccountingAgeingReport,
  type BalanceSheetReport,
  type CashFlowReport,
  type EquityChangesReport,
  type IncomeStatementReport,
  type InferredAccount,
  type LedgerReport,
  type Money,
  type ReconciliationCheck,
  type StatementSection,
  type TrialBalanceAmounts,
  type TrialBalanceReport,
} from "@/types/accounting-reports";

/** A report amount in the unit the viewer chose (exact; negatives in brackets). */
function Amount({ value, unit }: { value: number | string | null | undefined; unit: MoneyUnit }) {
  return <>{formatReportMoney(value, unit)}</>;
}

const AMOUNT = "text-end tabular-nums whitespace-nowrap";

function Row({ title, amount, strong, unit }: { title: string; amount?: Money; strong?: boolean; unit: MoneyUnit }) {
  return (
    <TableRow className={strong ? "font-bold" : undefined}>
      <TableCell className="whitespace-normal">{title}</TableCell>
      <TableCell className={AMOUNT}>{amount === undefined ? "" : <Amount value={amount} unit={unit} />}</TableCell>
    </TableRow>
  );
}

function Section({ section, total, unit }: { section: StatementSection; total?: string; unit: MoneyUnit }) {
  if (section.lines.length === 0) return null;
  return (
    <>
      <Row title={section.title} strong unit={unit} />
      {section.lines.map((line) => (
        <Row key={line.line} title={line.title} amount={line.amount} unit={unit} />
      ))}
      {total && <Row title={total} amount={section.total} strong unit={unit} />}
    </>
  );
}

function StatementTable({ children, unit }: { children: React.ReactNode; unit: MoneyUnit }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>شرح</TableHead>
          <TableHead className="text-end">مبلغ ({UNIT_SUFFIX[unit]})</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

/** Reconciliation result and any accounts classified from their name. */
export function ReportNotes({
  checks,
  inferred,
}: {
  checks?: ReconciliationCheck[];
  inferred?: InferredAccount[];
}) {
  const failed = checks?.filter((check) => !check.ok) ?? [];
  return (
    <div className="grid gap-1 px-4 py-3 text-xs text-muted-foreground" data-testid="report-reconciliation-notes">
      {checks && failed.length === 0 && <p>با تراز آزمایشی می‌خواند.</p>}
      {failed.map((check) => (
        <p key={check.key} role="alert" className="font-medium text-destructive">
          نمی‌خواند: {check.title}
        </p>
      ))}
      {inferred && inferred.length > 0 && (
        <p>
          ردیف گزارش {inferred.length} حساب از روی نام و نوع آن تعیین شده است:{" "}
          {inferred.slice(0, 8).map((account) => account.code).join("، ")}
          {inferred.length > 8 ? "، ..." : ""}
        </p>
      )}
    </div>
  );
}

export function BalanceSheetView({ report }: { report: BalanceSheetReport }) {
  const [unit] = useMoneyUnit();
  return (
    <div data-testid="report-view-balance-sheet">
      <StatementTable unit={unit}>
        <Section section={report.currentAssets} total="جمع دارایی‌های جاری" unit={unit} />
        <Section section={report.nonCurrentAssets} total="جمع دارایی‌های غیرجاری" unit={unit} />
        <Row title="جمع دارایی‌ها" amount={report.totalAssets} strong unit={unit} />
        <Section section={report.currentLiabilities} total="جمع بدهی‌های جاری" unit={unit} />
        <Section section={report.nonCurrentLiabilities} total="جمع بدهی‌های غیرجاری" unit={unit} />
        <Row title="جمع بدهی‌ها" amount={report.totalLiabilities} strong unit={unit} />
        <Section section={report.equity} total="جمع حقوق مالکانه" unit={unit} />
        <Row title="جمع بدهی‌ها و حقوق مالکانه" amount={report.totalLiabilitiesAndEquity} strong unit={unit} />
      </StatementTable>
      <ReportNotes checks={report.checks} inferred={report.inferredAccounts} />
    </div>
  );
}

export function IncomeStatementView({ report }: { report: IncomeStatementReport }) {
  const [unit] = useMoneyUnit();
  const lines = (section: StatementSection) =>
    section.lines.map((line) => <Row key={line.line} title={line.title} amount={line.amount} unit={unit} />);
  return (
    <div data-testid="report-view-income-statement">
      <StatementTable unit={unit}>
        {lines(report.revenue)}
        {lines(report.costOfSales)}
        <Row title="سود (زیان) ناخالص" amount={report.grossProfit} strong unit={unit} />
        {lines(report.operatingExpenses)}
        {lines(report.otherOperatingIncome)}
        <Row title="سود (زیان) عملیاتی" amount={report.operatingProfit} strong unit={unit} />
        {lines(report.financeCosts)}
        {lines(report.nonOperating)}
        <Row title="سود (زیان) قبل از مالیات" amount={report.profitBeforeTax} strong unit={unit} />
        {lines(report.incomeTax)}
        <Row title="سود (زیان) خالص" amount={report.netProfit} strong unit={unit} />
      </StatementTable>
      <ReportNotes inferred={report.inferredAccounts} />
    </div>
  );
}

export function CashFlowView({ report }: { report: CashFlowReport }) {
  const [unit] = useMoneyUnit();
  return (
    <div data-testid="report-view-cash-flow">
      <StatementTable unit={unit}>
        <Row title="سود (زیان) خالص" amount={report.netProfit} unit={unit} />
        <Section section={report.operating} unit={unit} />
        <Row title="جریان خالص نقد از فعالیت‌های عملیاتی" amount={report.operatingCash} strong unit={unit} />
        <Section section={report.investing} total="جریان خالص نقد از فعالیت‌های سرمایه‌گذاری" unit={unit} />
        <Section section={report.financing} total="جریان خالص نقد از فعالیت‌های تأمین مالی" unit={unit} />
        <Row title="خالص افزایش (کاهش) در موجودی نقد" amount={report.netChange} strong unit={unit} />
        <Row title="موجودی نقد ابتدای دوره" amount={report.openingCash} unit={unit} />
        <Row title="موجودی نقد پایان دوره" amount={report.closingCash} strong unit={unit} />
      </StatementTable>
      <ReportNotes checks={report.checks} inferred={report.inferredAccounts} />
    </div>
  );
}

export function EquityChangesView({ report }: { report: EquityChangesReport }) {
  const [unit] = useMoneyUnit();
  return (
    <div data-testid="report-view-equity-changes">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>شرح</TableHead>
            {["سرمایه", "اندوخته قانونی", "سایر اندوخته‌ها", "سود انباشته", "جمع کل"].map((title) => (
              <TableHead key={title} className="text-end">
                {title}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.rows.map((row) => (
            <TableRow key={row.key} className={row.key === "closing" ? "font-bold" : undefined}>
              <TableCell className="whitespace-normal">{row.title}</TableCell>
              {[row.capital, row.legalReserve, row.otherReserves, row.retainedEarnings, row.total].map(
                (amount, index) => (
                  <TableCell key={index} className={AMOUNT}>
                    <Amount value={amount} unit={unit} />
                  </TableCell>
                ),
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ReportNotes checks={report.checks} inferred={report.inferredAccounts} />
    </div>
  );
}

export function TrialBalanceView({ report }: { report: TrialBalanceReport }) {
  const [unit] = useMoneyUnit();
  const amounts = (row: TrialBalanceAmounts) =>
    report.groups.flatMap((group) => [row[`${group}Debit`], row[`${group}Credit`]]);
  return (
    <div data-testid="report-view-trial-balance">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>کد</TableHead>
            <TableHead>نام حساب</TableHead>
            {report.groups.flatMap((group) =>
              ["بدهکار", "بستانکار"].map((side) => (
                <TableHead key={`${group}-${side}`} className="text-end">
                  {TRIAL_BALANCE_GROUP_LABELS[group]} {side}
                </TableHead>
              )),
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.rows.map((row) => (
            <TableRow key={row.code}>
              <TableCell>{row.code}</TableCell>
              <TableCell className="min-w-40 whitespace-normal">{row.name}</TableCell>
               {amounts(row).map((amount, index) => (
                 <TableCell key={index} className={AMOUNT}>
                   <Amount value={amount} unit={unit} />
                 </TableCell>
               ))}
            </TableRow>
          ))}
          <TableRow className="font-bold">
            <TableCell />
            <TableCell>جمع</TableCell>
          {amounts(report.totals).map((amount, index) => (
            <TableCell key={index} className={AMOUNT}>
              <Amount value={amount} unit={unit} />
            </TableCell>
          ))}
          </TableRow>
        </TableBody>
      </Table>
      {report.balanced === false && (
        <p role="alert" className="px-4 py-3 text-sm font-medium text-destructive">
          جمع بدهکار و بستانکار برابر نیست.
        </p>
      )}
    </div>
  );
}

export function LedgerView({ report }: { report: LedgerReport }) {
  const [unit] = useMoneyUnit();
  return (
    <div data-testid="report-view-ledger">
      <p className="px-4 pt-3 text-sm font-medium">
        {report.accountCode} {report.accountName}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>تاریخ</TableHead>
            <TableHead>سند</TableHead>
            <TableHead>حساب</TableHead>
            <TableHead>تفصیلی</TableHead>
            <TableHead>شرح</TableHead>
            <TableHead className="text-end">بدهکار</TableHead>
            <TableHead className="text-end">بستانکار</TableHead>
            <TableHead className="text-end">مانده</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
      <TableRow className="font-bold">
        <TableCell colSpan={7}>مانده ابتدای دوره</TableCell>
        <TableCell className={AMOUNT}><Amount value={report.opening} unit={unit} /></TableCell>
      </TableRow>
          {report.lines.map((line, index) => (
            <TableRow key={`${line.journalEntryId}-${index}`}>
              <TableCell className="whitespace-nowrap">{formatJalaliDate(line.date)}</TableCell>
              <TableCell>{line.entryNumber}</TableCell>
              <TableCell>{line.accountCode}</TableCell>
              <TableCell>{line.partyCode ?? "—"}</TableCell>
              <TableCell className="min-w-48 whitespace-normal">{line.description}</TableCell>
              <TableCell className={AMOUNT}><Amount value={line.debit} unit={unit} /></TableCell>
              <TableCell className={AMOUNT}><Amount value={line.credit} unit={unit} /></TableCell>
              <TableCell className={AMOUNT}><Amount value={line.running} unit={unit} /></TableCell>
            </TableRow>
          ))}
      <TableRow className="font-bold">
        <TableCell colSpan={5}>جمع و مانده پایان دوره</TableCell>
        <TableCell className={AMOUNT}><Amount value={report.totalDebit} unit={unit} /></TableCell>
        <TableCell className={AMOUNT}><Amount value={report.totalCredit} unit={unit} /></TableCell>
        <TableCell className={AMOUNT}><Amount value={report.closing} unit={unit} /></TableCell>
      </TableRow>
        </TableBody>
      </Table>
      {report.truncated && (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          فهرست کوتاه شده است؛ جمع‌ها کامل‌اند. دوره را کوتاه‌تر کنید یا خروجی بگیرید.
        </p>
      )}
    </div>
  );
}

export function formatAgeingBucketLabel(bucket: AccountingAgeingBucket): string {
  return bucket.toDay === null
    ? `بیش از ${bucket.fromDay - 1} روز`
    : `${bucket.fromDay} تا ${bucket.toDay} روز`;
}

export function AgeingView({ report }: { report: AccountingAgeingReport }) {
  const [unit] = useMoneyUnit();
  const unappliedLabel = report.side === "receivable" ? "پیش‌دریافت" : "پیش‌پرداخت";
  return (
    <>
      <p className="px-4 pt-3 text-xs text-muted-foreground" data-testid="ageing-report-as-of">
        در تاریخ {formatJalaliDate(report.asOf)} (سن از تاریخ سند، مبالغ به {UNIT_SUFFIX[unit]})
      </p>
      <Table data-testid="ageing-report-table">
        <TableHeader>
          <TableRow>
            <TableHead className="text-start">حساب</TableHead>
            <TableHead className="text-start">نام حساب</TableHead>
            <TableHead className="text-start">تفصیلی</TableHead>
            <TableHead className="text-start">قدیمی‌ترین قلم باز</TableHead>
            {report.buckets.map((bucket) => (
              <TableHead key={`${bucket.fromDay}-${bucket.toDay ?? "open"}`} className="text-end">
                {formatAgeingBucketLabel(bucket)}
              </TableHead>
            ))}
            <TableHead className="text-end">{unappliedLabel}</TableHead>
            <TableHead className="text-end">مانده</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.rows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={report.buckets.length + 6} className="text-center text-muted-foreground" data-testid="ageing-report-empty">
                مانده بازی برای نمایش وجود ندارد.
              </TableCell>
            </TableRow>
          ) : (
            <>
              {report.rows.map((row, index) => (
                <TableRow key={`${row.accountCode}-${row.partyCode ?? "none"}-${index}`}>
                  <TableCell className="text-start">{row.accountCode}</TableCell>
                  <TableCell className="min-w-36 whitespace-normal text-start">{row.accountName}</TableCell>
                  <TableCell className="text-start">{row.partyCode ?? "بدون تفصیلی"}</TableCell>
                  <TableCell className="whitespace-nowrap text-start">
                    {row.oldestOpenDay ? formatJalaliDate(row.oldestOpenDay) : "—"}
                  </TableCell>
                  {row.amounts.map((amount, idx) => (
                    <TableCell key={idx} className="text-end tabular-nums whitespace-nowrap">
                      <Amount value={amount} unit={unit} />
                    </TableCell>
                  ))}
                  <TableCell className="text-end tabular-nums whitespace-nowrap">
                    <Amount value={row.unapplied} unit={unit} />
                  </TableCell>
                  <TableCell className="text-end tabular-nums whitespace-nowrap font-medium">
                    <Amount value={row.balance} unit={unit} />
                  </TableCell>
                </TableRow>
              ))}
              <TableRow className="font-bold" data-testid="ageing-report-totals">
                <TableCell />
                <TableCell className="text-start">جمع</TableCell>
                <TableCell />
                <TableCell />
                {report.totals.amounts.map((amount, idx) => (
                  <TableCell key={idx} className="text-end tabular-nums whitespace-nowrap">
                    <Amount value={amount} unit={unit} />
                  </TableCell>
                ))}
                <TableCell className="text-end tabular-nums whitespace-nowrap">
                  <Amount value={report.totals.unapplied} unit={unit} />
                </TableCell>
                <TableCell className="text-end tabular-nums whitespace-nowrap">
                  <Amount value={report.totals.balance} unit={unit} />
                </TableCell>
              </TableRow>
            </>
          )}
        </TableBody>
      </Table>
    </>
  );
}
