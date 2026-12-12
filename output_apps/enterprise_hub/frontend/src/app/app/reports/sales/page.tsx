"use client";

import { useCallback, useEffect, useState } from "react";
import { ChartColumn, FileSpreadsheet, FileText, Loader2 } from "lucide-react";

import { ErrorNotice, LoadingLine, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { MoneyUnitSwitch } from "@/components/ui/money-unit-switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  downloadSalesReport,
  getSalesReport,
  type SalesReportGroupBy,
  type SalesReportResponse,
} from "@/lib/api/invoicing-client";
import { formatMoneyRial } from "@/lib/fa-format";
import { useMoneyUnit } from "@/lib/money-unit";
import {
  SALES_GROUP_BY_LABELS,
  SALES_KEY_COLUMN_LABELS,
  formatForeignNets,
  sumRialAmounts,
} from "@/lib/sales-report-ui";

export default function SalesReportPage() {
  const [unit] = useMoneyUnit();
  const [groupBy, setGroupBy] = useState<SalesReportGroupBy>("item");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState<"xlsx" | "pdf" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SalesReportResponse | null>(null);

  const loadReport = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const data = await getSalesReport(
          {
            groupBy,
            from: fromDate.trim() || undefined,
            to: toDate.trim() || undefined,
          },
          signal,
        );
        setReport(data);
      } catch (err) {
        if (signal?.aborted) return;
        setError(loadErrorMessage(err));
        setReport(null);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [groupBy, fromDate, toDate],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReport(controller.signal);
    return () => controller.abort();
  }, [loadReport]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    await loadReport();
  }

  async function handleExport(format: "xlsx" | "pdf") {
    setExporting(format);
    setError(null);
    try {
      await downloadSalesReport({
        groupBy,
        from: fromDate.trim() || undefined,
        to: toDate.trim() || undefined,
        format,
      });
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setExporting(null);
    }
  }

  const totalNet = report ? sumRialAmounts(report.groups.map((g) => g.net)) : "0";
  const totalVat = report ? sumRialAmounts(report.groups.map((g) => g.vat)) : "0";

  return (
    <EnterpriseRouteGuard>
      <div className="space-y-6" data-testid="sales-report-page">
        <PageHeader
          title="گزارش فروش"
          description="تحلیل فروش خالص (پس از کسر برگشت از فروش و اصلاحی) به تفکیک کالا، مشتری یا فروشنده با خروجی Excel و PDF"
          icon={<ChartColumn className="size-6 text-primary" aria-hidden="true" />}
          actions={<MoneyUnitSwitch />}
        />

        <Card>
          <CardHeader>
            <CardTitle className="text-base">فیلترهای گزارش فروش</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 items-end">
              <div className="space-y-1.5">
                <Label htmlFor="sales-group-by">گروه‌بندی</Label>
                <select
                  id="sales-group-by"
                  data-testid="sales-report-group-by"
                  value={groupBy}
                  onChange={(e) => setGroupBy(e.target.value as SalesReportGroupBy)}
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs"
                >
                  {(Object.entries(SALES_GROUP_BY_LABELS) as Array<[SalesReportGroupBy, string]>).map(
                    ([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ),
                  )}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sales-from-date">از تاریخ</Label>
                <JalaliDateInput
                  id="sales-from-date"
                  value={fromDate}
                  onChange={setFromDate}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sales-to-date">تا تاریخ</Label>
                <JalaliDateInput
                  id="sales-to-date"
                  value={toDate}
                  onChange={setToDate}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={loading} data-testid="sales-report-apply">
                  {loading && <Loader2 className="me-2 size-4 animate-spin" aria-hidden="true" />}
                  اعمال
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={loading || exporting !== null}
                  onClick={() => void handleExport("xlsx")}
                  data-testid="sales-report-export-xlsx"
                >
                  <FileSpreadsheet className="me-1.5 size-4" aria-hidden="true" />
                  Excel
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={loading || exporting !== null}
                  onClick={() => void handleExport("pdf")}
                  data-testid="sales-report-export-pdf"
                >
                  <FileText className="me-1.5 size-4" aria-hidden="true" />
                  PDF
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        {error && <ErrorNotice title="خطا در دریافت گزارش فروش" message={error} />}
        <LoadingLine show={loading} />

        {report && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs text-muted-foreground">جمع فروش خالص</CardTitle>
                </CardHeader>
                <CardContent className="text-lg font-semibold tabular-nums" data-testid="sales-report-total-net">
                  {formatMoneyRial(totalNet, unit)}
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs text-muted-foreground">جمع مالیات بر ارزش افزوده</CardTitle>
                </CardHeader>
                <CardContent className="text-lg font-semibold tabular-nums" data-testid="sales-report-total-vat">
                  {formatMoneyRial(totalVat, unit)}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardContent className="overflow-x-auto pt-6">
                <Table data-testid="sales-report-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-start">{SALES_KEY_COLUMN_LABELS[report.groupBy]}</TableHead>
                      <TableHead className="text-start">مقدار</TableHead>
                      <TableHead className="text-start">فروش خالص</TableHead>
                      <TableHead className="text-start">مالیات بر ارزش افزوده</TableHead>
                      <TableHead className="text-start">ارز و مبلغ ارزی</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.groups.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5} className="text-center text-muted-foreground" data-testid="sales-report-empty">
                          داده‌ای برای نمایش وجود ندارد.
                        </TableCell>
                      </TableRow>
                    ) : (
                      report.groups.map((row) => (
                        <TableRow key={row.key}>
                          <TableCell className="text-start font-medium">{row.key}</TableCell>
                          <TableCell className="text-start tabular-nums" dir="ltr">
                            {row.quantity}
                          </TableCell>
                          <TableCell className="text-start tabular-nums">{formatMoneyRial(row.net, unit)}</TableCell>
                          <TableCell className="text-start tabular-nums">{formatMoneyRial(row.vat, unit)}</TableCell>
                          <TableCell className="text-start tabular-nums" dir="ltr">
                            {formatForeignNets(row.foreign)}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
