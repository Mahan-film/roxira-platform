"use client";

import { useState, type FormEvent } from "react";
import { Plus, RefreshCcw, Trash2 } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { postRevaluation, type ForeignCurrency, type RevaluationResult } from "@/lib/api/fx-revaluation-client";
import { formatMoneyRial } from "@/lib/fa-format";
import { minorToRialString } from "@/lib/minor-money";
import {
  FOREIGN_CURRENCIES,
  MAX_BALANCES,
  buildRevaluationBody,
  emptyRow,
  itemTypeLabel,
  netImpactLabel,
  validateRevaluationForm,
  type BalanceRowInput,
} from "@/lib/fx-revaluation-ui";

const SELECT_CLASS = "h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm";

export default function FxRevaluationPage() {
  const { can, loading: accessLoading } = useAccess();
  const canPost = can("accounting", "post");

  const [period, setPeriod] = useState("");
  const [date, setDate] = useState("");
  const [rows, setRows] = useState<BalanceRowInput[]>([emptyRow()]);
  const [confirmed, setConfirmed] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<RevaluationResult | null>(null);

  function setRow<K extends keyof BalanceRowInput>(index: number, key: K, value: BalanceRowInput[K]) {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setResult(null);
    const input = { period, date, rows };
    const problem = validateRevaluationForm(input);
    setFormError(problem);
    if (problem) return;
    setSubmitting(true);
    try {
      setResult(await postRevaluation(buildRevaluationBody(input)));
      setConfirmed(false);
    } catch (err) {
      setFormError(loadErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="fx-revaluation-page">
        <PageHeader
          title="تسعیر ارز پایان دوره"
          description="مانده حساب‌های ارزی را با نرخ پایان دوره ارزیابی و سند سود یا زیان تسعیر را ثبت می‌کند. تکرار همان دوره با ورودی متفاوت پذیرفته نمی‌شود."
          icon={<RefreshCcw className="size-6" aria-hidden="true" />}
        />

        {accessLoading ? (
          <p className="text-sm text-muted-foreground" role="status">
            در حال بررسی دسترسی…
          </p>
        ) : !canPost ? (
          <ErrorNotice title="دسترسی کافی نیست" message="ثبت سند تسعیر ارز به دسترسی «قطعی‌سازی» در حسابداری نیاز دارد." />
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>ورودی تسعیر</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={submit} className="flex flex-col gap-4" data-testid="fx-form">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="grid gap-1">
                    <Label htmlFor="fx-period">دوره (سال-ماه، مثل 1405-08)</Label>
                    <Input id="fx-period" dir="ltr" value={period} onChange={(e) => setPeriod(e.target.value)} data-testid="fx-period" />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="fx-date">تاریخ سند</Label>
                    <JalaliDateInput id="fx-date" value={date} onChange={setDate} />
                  </div>
                </div>

                <div className="flex flex-col gap-3">
                  {rows.map((row, index) => (
                    <div key={index} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-2 lg:grid-cols-4" data-testid={`fx-row-${index}`}>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-code-${index}`}>کد حساب</Label>
                        <Input id={`fx-code-${index}`} dir="ltr" value={row.accountCode} onChange={(e) => setRow(index, "accountCode", e.target.value)} />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-name-${index}`}>عنوان حساب</Label>
                        <Input id={`fx-name-${index}`} maxLength={120} value={row.accountName} onChange={(e) => setRow(index, "accountName", e.target.value)} />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-cur-${index}`}>ارز</Label>
                        <select id={`fx-cur-${index}`} className={SELECT_CLASS} value={row.currency} onChange={(e) => setRow(index, "currency", e.target.value as ForeignCurrency)}>
                          {FOREIGN_CURRENCIES.map((currency) => (
                            <option key={currency.code} value={currency.code}>
                              {currency.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-amt-${index}`}>مبلغ ارزی (واحد جزء، مثل سنت)</Label>
                        <Input id={`fx-amt-${index}`} inputMode="numeric" dir="ltr" value={row.foreignAmountMinor} onChange={(e) => setRow(index, "foreignAmountMinor", e.target.value)} />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-book-${index}`}>ارزش دفتری (ریال)</Label>
                        <Input id={`fx-book-${index}`} inputMode="numeric" dir="ltr" value={row.bookValueRialMinor} onChange={(e) => setRow(index, "bookValueRialMinor", e.target.value)} />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`fx-rate-${index}`}>نرخ ریال به ازای هر واحد (اختیاری)</Label>
                        <Input id={`fx-rate-${index}`} inputMode="numeric" dir="ltr" value={row.rateRialPerUnit} onChange={(e) => setRow(index, "rateRialPerUnit", e.target.value)} />
                      </div>
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={row.isLiability} onChange={(e) => setRow(index, "isLiability", e.target.checked)} />
                        حساب بدهی (مثل پرداختنی ارزی)
                      </label>
                      <div className="flex items-end">
                        <Button type="button" variant="outline" size="sm" disabled={rows.length === 1} onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}>
                          <Trash2 aria-hidden="true" />
                          حذف ردیف
                        </Button>
                      </div>
                    </div>
                  ))}
                  <div>
                    <Button type="button" variant="outline" disabled={rows.length >= MAX_BALANCES} onClick={() => setRows((prev) => [...prev, emptyRow()])} data-testid="fx-add-row">
                      <Plus aria-hidden="true" />
                      افزودن حساب ارزی
                    </Button>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="fx-confirm" />
                  می‌دانم که با ثبت، یک سند حسابداری واقعی صادر می‌شود.
                </label>
                <div>
                  <Button type="submit" disabled={submitting || !confirmed} data-testid="fx-submit">
                    {submitting ? "در حال ثبت..." : "ثبت سند تسعیر"}
                  </Button>
                </div>
                {formError && (
                  <p className="text-sm text-destructive" role="alert" data-testid="fx-error">
                    {formError}
                  </p>
                )}
              </form>
            </CardContent>
          </Card>
        )}

        {result && (
          <Card data-testid="fx-result">
            <CardHeader>
              <CardTitle>
                نتیجهٔ تسعیر دورهٔ {result.plan.period}{" "}
                <Badge variant="outline">{netImpactLabel(result.plan.netImpactMinor)}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3 overflow-x-auto">
              <p className="text-sm">
                جمع سود: {formatMoneyRial(minorToRialString(result.plan.totalGainMinor))} — جمع زیان: {formatMoneyRial(minorToRialString(result.plan.totalLossMinor))} — اثر خالص: {formatMoneyRial(minorToRialString(result.plan.netImpactMinor))}
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>حساب</TableHead>
                    <TableHead>ارز</TableHead>
                    <TableHead>نرخ</TableHead>
                    <TableHead>ارزش جدید</TableHead>
                    <TableHead>ارزش دفتری</TableHead>
                    <TableHead>تفاوت</TableHead>
                    <TableHead>نوع</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.plan.items.map((item) => (
                    <TableRow key={`${item.accountCode}-${item.currency}`}>
                      <TableCell>
                        {item.accountName}
                        <span className="block text-xs text-muted-foreground" dir="ltr">
                          {item.accountCode}
                        </span>
                      </TableCell>
                      <TableCell dir="ltr">{item.currency}</TableCell>
                      <TableCell>{formatMoneyRial(item.rateRialPerUnit)}</TableCell>
                      <TableCell>{formatMoneyRial(minorToRialString(item.currentValueRialMinor))}</TableCell>
                      <TableCell>{formatMoneyRial(minorToRialString(item.bookValueRialMinor))}</TableCell>
                      <TableCell>{formatMoneyRial(minorToRialString(item.diffRialMinor))}</TableCell>
                      <TableCell>{itemTypeLabel(item.type)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
