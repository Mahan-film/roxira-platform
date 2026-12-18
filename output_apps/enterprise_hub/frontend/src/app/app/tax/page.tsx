"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Download, FileCheck, FileText, Send, Sparkles } from "lucide-react";

import {
  ErrorNotice,
  LoadingLine,
  PageHeader,
  loadErrorMessage,
} from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { listInvoices } from "@/lib/api/invoicing-client";
import { ApiClientError } from "@/lib/api/http-client";
import {
  type SeasonalCsvKind,
  downloadSeasonalCsv,
  downloadVatReturn,
  getMoadianStatus,
  getMoadianSubmission,
  getSeasonalTransactions,
  getSeasonalVat,
  getVatReturn,
  preflightMoadianInvoice,
  submitToMoadian,
} from "@/lib/api/moadian-seasonal-client";
import type { MoadianPreFlightError } from "@/lib/moadian-preflight";
import { formatMoneyRial, formatNumber } from "@/lib/fa-format";
import { nextDeadlineView, type NextDeadlineInput } from "@/lib/tax-deadline";
import { InvoiceStatus, type InvoiceResponseDto } from "@/types/invoicing";
import {
  MOADIAN_STATUS_LABELS,
  type MoadianStatusResponse,
  type MoadianSubmissionResponse,
  type SeasonalTransactionsResponse,
  type SeasonalVatReport,
  type VatReturnDraft,
} from "@/types/moadian-seasonal";

const POLL_INTERVAL_MS = 5_000;
const MAX_POLLS = 24;
const QUARTER_LABELS = ["بهار", "تابستان", "پاییز", "زمستان"];
const selectClass =
  "h-11 min-h-[44px] rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function DeadlineCard({ input }: { input: NextDeadlineInput }) {
  const view = nextDeadlineView(input);
  return (
    <Card data-testid="tax-deadline-card">
      <CardHeader>
        <CardTitle className="text-base">مهلت بعدی</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-1 text-sm">
        {view.state === "loading" && <LoadingLine show />}
        {view.state === "empty" && (
          <p className="text-muted-foreground">اطلاعی برای این فصل نیست</p>
        )}
        {view.state === "ready" && (
          <>
            <p>
              پایان فصل: {view.dateLabel}
              {view.amountLabel ? ` — قابل پرداخت: ${view.amountLabel}` : ""}
            </p>
            <p className="text-xs text-muted-foreground">{view.note}</p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function currentJalali(): { year: number; quarter: number } {
  const parts = new Intl.DateTimeFormat("en-US-u-ca-persian-nu-latn", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "numeric",
  }).formatToParts(new Date());
  const pick = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: pick("year"), quarter: Math.ceil(pick("month") / 3) };
}

function MoadianCard() {
  const [status, setStatus] = useState<MoadianStatusResponse | null>(null);
  const [invoices, setInvoices] = useState<InvoiceResponseDto[]>([]);
  const [invoiceId, setInvoiceId] = useState("");
  const [submission, setSubmission] = useState<MoadianSubmissionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preFlightErrors, setPreFlightErrors] = useState<MoadianPreFlightError[]>([]);
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [search, setSearch] = useState("");
  const selectedRef = useRef("");

  const stopPolling = useCallback(() => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    pollTimer.current = null;
    setPolling(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    getMoadianStatus(controller.signal)
      .then(setStatus)
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(loadErrorMessage(err));
      });
    return () => {
      controller.abort();
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, []);

  /** Server-side filtered lookup (status + number/buyer search), never a client filter of one page. */
  const searchInvoices = useCallback(async (query: string) => {
    setError(null);
    try {
      const [issued, paid] = await Promise.all(
        [InvoiceStatus.ISSUED, InvoiceStatus.PAID].map((status) =>
          listInvoices({ status, search: query || undefined, limit: 50 }),
        ),
      );
      setInvoices([...issued.data, ...paid.data]);
    } catch (err) {
      setError(loadErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial list load
    void searchInvoices("");
  }, [searchInvoices]);

  const poll = useCallback((id: string, startCount: number) => {
    const tick = (count: number) => {
      setPolling(true);
      pollTimer.current = setTimeout(async () => {
        try {
          const next = await getMoadianSubmission(id);
          if (selectedRef.current !== id) return;
          setSubmission(next);
          const final =
            next.status === "SUCCESS" ||
            next.status === "FAILED" ||
            next.status === "ERROR";
          if (final || count + 1 >= MAX_POLLS) {
            setPolling(false);
            return;
          }
          tick(count + 1);
        } catch (err) {
          if (selectedRef.current !== id) return;
          setError(loadErrorMessage(err));
          setPolling(false);
        }
      }, POLL_INTERVAL_MS);
    };
    tick(startCount);
  }, []);

  /** Changing the invoice drops the previous one's polling/result and loads this invoice's own status. */
  async function selectInvoice(id: string) {
    stopPolling();
    setSubmission(null);
    setError(null);
    setPreFlightErrors([]);
    setInvoiceId(id);
    selectedRef.current = id;
    if (!id) return;
    if (status?.enabled) {
      try {
        const pre = await preflightMoadianInvoice(id);
        if (selectedRef.current === id) {
          setPreFlightErrors(pre.errors);
        }
      } catch (err) {
        // No local re-validation: the server result is the only source of truth.
        if (selectedRef.current === id) setError(loadErrorMessage(err));
      }
    } else if (status === undefined) {
      if (selectedRef.current === id) {
        setError("امکان بررسی پیش‌پرواز صورتحساب وجود ندارد؛ وضعیت سامانه مودیان هنوز دریافت نشده است.");
      }
    }
    try {
      const existing = await getMoadianSubmission(id);
      // Ignore a late answer for an invoice that is no longer selected.
      if (selectedRef.current !== id) return;
      setSubmission(existing);
      if (existing.status === "QUEUED" || existing.status === "SENT") poll(id, 0);
    } catch (err) {
      // 404 = never submitted: nothing to show.
      if (err instanceof ApiClientError && err.statusCode === 404) return;
      if (selectedRef.current === id) setError(loadErrorMessage(err));
    }
  }

  async function submit() {
    if (!invoiceId) return;
    setBusy(true);
    setError(null);
    stopPolling();
    try {
      const pre = await preflightMoadianInvoice(invoiceId);
      if (!pre.valid) {
        setPreFlightErrors(pre.errors);
        setError("خطاهای اعتبارسنجی پیش از ارسال مودیان وجود دارد؛ لطفاً اطلاعات صورتحساب را اصلاح کنید.");
        setBusy(false);
        return;
      }
      setPreFlightErrors([]);
    } catch (err) {
      setError(loadErrorMessage(err));
      setBusy(false);
      return;
    }
    try {
      const id = invoiceId;
      const result = await submitToMoadian(id);
      // Ignore a late answer for an invoice that is no longer selected.
      if (selectedRef.current !== id) return;
      setSubmission(result);
      poll(id, 0);
    } catch (err) {
      // 503 is the documented "flag off / key storage missing" answer.
      setError(
        err instanceof ApiClientError && err.statusCode === 503
          ? `ارسال ممکن نیست: ${err.details.join(" | ")}`
          : loadErrorMessage(err),
      );
    } finally {
      setBusy(false);
    }
  }

  const enabled = status?.enabled === true;
  const configured = status?.configured === true;
  const canSubmit = enabled && configured && invoiceId !== "" && !busy;

  return (
    <Card data-testid="tax-moadian-card">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
          <span className="flex items-center gap-2">
            <Send className="size-4" /> اتصال به سامانه مودیان
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/app/tax/kartable"
              className={buttonVariants({ variant: "outline", size: "sm", className: "gap-1.5 text-xs min-h-[44px] min-w-[44px]" })}
            >
              <FileCheck className="h-3.5 w-3.5 text-primary" />
              مغایرت‌گیری کارپوشه
            </Link>
            <Link
              href="/app/tax/wizard"
              className={buttonVariants({ variant: "outline", size: "sm", className: "gap-1.5 text-xs min-h-[44px] min-w-[44px]" })}
            >
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              ویزارد راه‌اندازی مودیان
            </Link>
          </div>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!status && !error && <LoadingLine show />}
        {status && !enabled && (
          <Alert>
            <AlertTitle>اتصال زنده خاموش است</AlertTitle>
            <AlertDescription>
              پرچم MOADIAN_ENABLED روی سرور فعال نیست؛ هیچ صورتحسابی به سامانه
              مودیان ارسال نمی‌شود. فعال‌سازی فقط پس از آزمون روی محیط آزمایشی
              سامانه و با تصمیم مدیر انجام می‌شود.
            </AlertDescription>
          </Alert>
        )}
        {status && enabled && !configured && (
          <Alert>
            <AlertTitle>اطلاعات اتصال ثبت نشده است</AlertTitle>
            <AlertDescription className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mt-1">
              <span>
                شناسه حافظه مالیاتی، گواهی و کلید خصوصی این سازمان هنوز ثبت نشده
                است (PUT moadian/credentials).
              </span>
              <Link
                href="/app/tax/wizard"
                className={buttonVariants({
                  variant: "outline",
                  size: "sm",
                  className: "gap-1 text-xs whitespace-nowrap min-h-[44px] min-w-[44px]",
                })}
              >
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                شروع ویزارد راه‌اندازی
              </Link>
            </AlertDescription>
          </Alert>
        )}
        {status && (
          <div className="flex flex-wrap gap-2 text-sm" data-testid="tax-moadian-status">
            <Badge variant={enabled ? "default" : "outline"} data-testid="tax-moadian-enabled-badge">
              پرچم اتصال: {enabled ? "روشن" : "خاموش"}
            </Badge>
            <Badge variant={configured ? "default" : "outline"} data-testid="tax-moadian-configured-badge">
              اطلاعات اتصال: {configured ? "ثبت‌شده" : "ثبت نشده"}
            </Badge>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <input
            id="moadian-search-invoice"
            data-testid="tax-moadian-search-input"
            aria-label="جست‌وجوی صورتحساب"
            placeholder="شماره یا نام خریدار"
            className={`${selectClass} w-full sm:w-48`}
            value={search}
            disabled={!enabled}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void searchInvoices(search.trim());
            }}
          />
          <Button
            variant="outline"
            size="sm"
            className="min-h-[44px] min-w-[44px]"
            disabled={!enabled}
            onClick={() => void searchInvoices(search.trim())}
          >
            جست‌وجو
          </Button>
          <select
            id="moadian-select-invoice"
            data-testid="tax-moadian-invoice-select"
            aria-label="صورتحساب"
            className={`${selectClass} w-full sm:w-auto flex-1`}
            value={invoiceId}
            disabled={!enabled || busy}
            onChange={(e) => void selectInvoice(e.target.value)}
          >
            <option value="">انتخاب صورتحساب صادرشده…</option>
            {invoices.map((i) => (
              <option key={i.id} value={i.id}>
                {i.taxInvoiceNumber} — {i.buyerInfo?.name}
              </option>
            ))}
          </select>
          <Button
            data-testid="tax-moadian-submit-btn"
            className="min-h-[44px] min-w-[44px]"
            onClick={submit}
            disabled={!canSubmit}
          >
            {busy ? "در حال ارسال…" : "ارسال به مودیان"}
          </Button>
        </div>

        {preFlightErrors.length > 0 && (
          <Alert variant="destructive">
            <AlertTitle>خطاهای پیش از ارسال مودیان ({preFlightErrors.length} مورد)</AlertTitle>
            <AlertDescription>
              <ul className="list-disc ps-5 text-xs space-y-1 mt-2">
                {preFlightErrors.map((err, idx) => (
                  <li key={idx}>
                    <span className="font-semibold">{err.field}:</span> {err.message}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {error && <ErrorNotice title="خطا در ارسال به مودیان" message={error} />}

        {submission && (
          <div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={submission.status === "SUCCESS" ? "default" : submission.status === "SENT" || submission.status === "QUEUED" ? "outline" : "destructive"}>
                {MOADIAN_STATUS_LABELS[submission.status]}
              </Badge>
              {polling && <span className="text-muted-foreground">در حال پیگیری وضعیت…</span>}
            </div>
            <div className="text-muted-foreground">
              شماره مالیاتی: <span dir="ltr">{submission.taxId}</span>
              {submission.referenceNumber && (
                <> — شماره مرجع: <span dir="ltr">{submission.referenceNumber}</span></>
              )}
            </div>
            {submission.errors.length > 0 && (
              <ul className="list-disc ps-5 text-destructive">
                {submission.errors.map((e, i) => (
                  <li key={i}>
                    <span dir="ltr">{e.code}</span>: {e.message}
                  </li>
                ))}
              </ul>
            )}
            {submission.warnings.length > 0 && (
              <ul className="list-disc ps-5 text-muted-foreground">
                {submission.warnings.map((w, i) => (
                  <li key={i}>
                    <span dir="ltr">{w.code}</span>: {w.message}
                  </li>
                ))}
              </ul>
            )}
            {!polling && (submission.status === "QUEUED" || submission.status === "SENT") && (
              <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => poll(submission.invoiceId, 0)}>
                ادامه پیگیری وضعیت
              </Button>
            )}
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          نتیجه نمایش‌داده‌شده پاسخ استعلام سامانه است و تأیید نهایی پذیرش
          صورتحساب را باید در کارپوشه مالیاتی بررسی کنید. این ماژول هنوز روی
          محیط واقعی سامانه آزموده نشده است.
        </p>
      </CardContent>
    </Card>
  );
}

function SeasonalCard({ onDeadline }: { onDeadline: (input: NextDeadlineInput) => void }) {
  const [{ year: initialYear, quarter: initialQuarter }] = useState(currentJalali);
  const [year, setYear] = useState(initialYear);
  const [quarter, setQuarter] = useState(initialQuarter);
  const [vat, setVat] = useState<SeasonalVatReport | null>(null);
  const [tx, setTx] = useState<SeasonalTransactionsResponse | null>(null);
  const [ret, setRet] = useState<VatReturnDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset before each fetch
    setLoading(true);
    Promise.all([
      getSeasonalVat(year, quarter, controller.signal),
      getSeasonalTransactions(year, quarter, controller.signal),
      getVatReturn(year, quarter, controller.signal),
    ])
      .then(([v, t, r]) => {
        setVat(v);
        setTx(t);
        setRet(r);
        setError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(loadErrorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [year, quarter]);

  useEffect(() => {
    onDeadline({ periodTo: vat?.period.to ?? null, payable: ret?.payable ?? null, loading });
  }, [vat, ret, loading, onDeadline]);

  async function downloadReturn(format: "xlsx" | "pdf") {
    try {
      await downloadVatReturn(format, year, quarter);
    } catch (err) {
      setError(loadErrorMessage(err));
    }
  }

  async function download(kind: SeasonalCsvKind) {
    try {
      await downloadSeasonalCsv(kind, year, quarter);
    } catch (err) {
      setError(loadErrorMessage(err));
    }
  }

  return (
    <Card data-testid="tax-seasonal-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <FileText className="size-4" /> گزارش فصلی ارزش افزوده و معاملات
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <input
            aria-label="سال شمسی"
            data-testid="tax-vat-year-input"
            type="number"
            min={1300}
            max={1600}
            className={`${selectClass} w-24`}
            value={year}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1300 && n <= 1600) setYear(n);
            }}
          />
          <select
            aria-label="فصل"
            data-testid="tax-vat-quarter-select"
            className={selectClass}
            value={quarter}
            onChange={(e) => setQuarter(Number(e.target.value))}
          >
            {QUARTER_LABELS.map((label, i) => (
              <option key={label} value={i + 1}>
                فصل {formatNumber(i + 1)} — {label}
              </option>
            ))}
          </select>
          <Button variant="outline" size="sm" className="min-h-[44px]" data-testid="tax-vat-csv-btn" onClick={() => download("vat-seasonal")} disabled={loading || !vat}>
            <Download className="size-4" /> CSV ارزش افزوده
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" data-testid="tax-sales-csv-btn" onClick={() => download("seasonal-transactions")} disabled={loading || !tx}>
            <Download className="size-4" /> CSV فهرست فروش
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" data-testid="tax-purchases-csv-btn" onClick={() => download("seasonal-purchases")} disabled={loading || !tx}>
            <Download className="size-4" /> CSV خرید و مالیات ورودی
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" data-testid="tax-vat-return-xlsx-btn" onClick={() => downloadReturn("xlsx")} disabled={loading || !ret}>
            <Download className="size-4" /> اظهارنامه Excel
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" data-testid="tax-vat-return-pdf-btn" onClick={() => downloadReturn("pdf")} disabled={loading || !ret}>
            <Download className="size-4" /> اظهارنامه PDF
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => download("journal")} disabled={loading}>
            <Download className="size-4" /> CSV دفتر روزنامه (قالب تأییدنشده)
          </Button>
          <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => download("ledger")} disabled={loading}>
            <Download className="size-4" /> CSV دفتر کل (قالب تأییدنشده)
          </Button>
        </div>
        <LoadingLine show={loading} />
        {error && <ErrorNotice title="خطا در دریافت اظهارنامه ارزش افزوده" message={error} />}

        {ret && (
          <Alert variant={ret.ledger.reconciled ? "default" : "destructive"} data-testid="tax-vat-return-alert">
            <AlertTitle>پیش‌نویس اظهارنامه ارزش افزوده</AlertTitle>
            <AlertDescription>
              مالیات فروش {formatMoneyRial(Number(ret.output.vat))} — مالیات ورودی{" "}
              {formatMoneyRial(Number(ret.input.vat))} — قابل پرداخت {formatMoneyRial(Number(ret.payable))} — اعتبار
              انتقالی {formatMoneyRial(Number(ret.creditCarriedForward))}.{" "}
              {ret.ledger.reconciled
                ? "با دفتر کل مطابقت دقیق دارد."
                : `اختلاف با دفتر کل: ${formatMoneyRial(Number(ret.ledger.difference))}.`}{" "}
              عوارض و انتقال اعتبار هنوز تأیید نشده (unclear) است.
            </AlertDescription>
          </Alert>
        )}

        {vat && (
          <>
            <p className="text-sm text-muted-foreground">
              بازه: <span dir="ltr">{vat.period.label}</span> — {formatNumber(vat.sales.invoiceCount)} صورتحساب
            </p>
            <div className="w-full overflow-x-auto">
              <Table data-testid="tax-vat-sales-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>نرخ</TableHead>
                    <TableHead>تعداد سطر</TableHead>
                    <TableHead>مبلغ مشمول</TableHead>
                    <TableHead>مالیات</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {vat.sales.byRate.map((r) => (
                    <TableRow key={r.rate}>
                      <TableCell>{formatNumber(r.rate * 100)}٪</TableCell>
                      <TableCell>{formatNumber(r.invoiceLines)}</TableCell>
                      <TableCell>{formatMoneyRial(Number(r.taxableBase))}</TableCell>
                      <TableCell>{formatMoneyRial(Number(r.vat))}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow className="font-semibold">
                    <TableCell>جمع فروش</TableCell>
                    <TableCell />
                    <TableCell>{formatMoneyRial(Number(vat.sales.taxableBase))}</TableCell>
                    <TableCell>{formatMoneyRial(Number(vat.sales.vat))}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
            <Alert>
              <AlertTitle>خرید و مالیات ورودی</AlertTitle>
              <AlertDescription>
                {formatNumber(vat.purchases.documentCount)} سند خرید (
                {formatNumber(vat.purchases.invoiceCount)} صورتحساب،{" "}
                {formatNumber(vat.purchases.captureCount)} سند ثبت‌شده) — مبلغ مشمول{" "}
                {formatMoneyRial(Number(vat.purchases.taxableBase))}، مالیات ورودی{" "}
                {formatMoneyRial(Number(vat.purchases.inputVat))}
                {vat.purchases.unreadableCaptures > 0
                  ? ` — ${formatNumber(vat.purchases.unreadableCaptures)} سند ثبت‌شده خوانا نبود و لحاظ نشد`
                  : ""}
                . کسر مالیات ورودی به تطبیق کارپوشه وابسته است که هنوز انجام نمی‌شود.
              </AlertDescription>
            </Alert>
          </>
        )}

        {tx && tx.rows.length > 0 && (
          <div className="w-full overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>شماره</TableHead>
                  <TableHead>تاریخ</TableHead>
                  <TableHead>خریدار</TableHead>
                  <TableHead>مشمول</TableHead>
                  <TableHead>مالیات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tx.rows.map((r) => (
                  <TableRow key={r.taxInvoiceNumber}>
                    <TableCell dir="ltr">{r.taxInvoiceNumber}</TableCell>
                    <TableCell dir="ltr">{r.issuedAtJalali}</TableCell>
                    <TableCell>{r.buyerName}</TableCell>
                    <TableCell>{formatMoneyRial(Number(r.taxableBase))}</TableCell>
                    <TableCell>{formatMoneyRial(Number(r.vat))}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {tx && tx.rows.length === 0 && !loading && (
          <p className="text-sm text-muted-foreground">در این فصل صورتحساب صادرشده‌ای ثبت نشده است.</p>
        )}

        {vat && (
          <ul className="list-disc ps-5 text-xs text-muted-foreground">
            {vat.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export default function TaxPage() {
  const [tab, setTab] = useState<"vat" | "moadian">("vat");
  const [deadline, setDeadline] = useState<NextDeadlineInput>({ loading: true });

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="tax-page">
        <PageHeader
          title="مالیات و مودیان"
          description="ارسال صورتحساب به سامانه مودیان (پیش‌فرض خاموش) و گزارش فصلی ارزش افزوده و معاملات."
        />
        <DeadlineCard input={deadline} />
        <div role="tablist" aria-label="بخش‌های مالیات" className="flex flex-wrap gap-2">
          <Button
            id="tax-tab-vat"
            data-testid="tax-tab-vat"
            role="tab"
            aria-selected={tab === "vat"}
            aria-controls="tax-panel-vat"
            className="min-h-[44px] min-w-[44px] px-4"
            variant={tab === "vat" ? "default" : "outline"}
            onClick={() => setTab("vat")}
          >
            ارزش افزوده
          </Button>
          <Button
            id="tax-tab-moadian"
            data-testid="tax-tab-moadian"
            role="tab"
            aria-selected={tab === "moadian"}
            aria-controls="tax-panel-moadian"
            className="min-h-[44px] min-w-[44px] px-4"
            variant={tab === "moadian" ? "default" : "outline"}
            onClick={() => setTab("moadian")}
          >
            سامانه مودیان
          </Button>
        </div>
        <div role="tabpanel" id="tax-panel-vat" aria-labelledby="tax-tab-vat" hidden={tab !== "vat"}>
          <SeasonalCard onDeadline={setDeadline} />
        </div>
        <div role="tabpanel" id="tax-panel-moadian" aria-labelledby="tax-tab-moadian" hidden={tab !== "moadian"}>
          <MoadianCard />
        </div>
      </div>
    </EnterpriseRouteGuard>
  );
}
