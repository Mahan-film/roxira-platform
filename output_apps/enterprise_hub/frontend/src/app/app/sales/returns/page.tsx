"use client";

import { useState, type FormEvent } from "react";
import { PackageX, Plus, Trash2 } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { ApiClientError } from "@/lib/api/http-client";
import { createSalesReturn, type SalesReturn } from "@/lib/api/sales-returns-client";
import { formatMoneyRial, formatNumber } from "@/lib/fa-format";
import { formatSalesCycleError } from "@/lib/sales-cycle-ui";
import { buildReturnBody, emptyReturnLine, validateReturnForm, type ReturnLineInput } from "@/lib/sales-returns-ui";

export default function SalesReturnsPage() {
  const { can, loading: accessLoading } = useAccess();
  const canCreate = can("invoicing", "create");

  const [invoiceId, setInvoiceId] = useState("");
  const [returnDate, setReturnDate] = useState("");
  const [lines, setLines] = useState<ReturnLineInput[]>([emptyReturnLine()]);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SalesReturn | null>(null);
  // One key per form attempt: a double click or retry returns the same return instead of creating a second one.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  function setLine(index: number, key: keyof ReturnLineInput, value: string) {
    setLines((prev) => prev.map((line, i) => (i === index ? { ...line, [key]: value } : line)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setResult(null);
    const input = { invoiceId, returnDate, lines };
    const problem = validateReturnForm(input);
    setFormError(problem);
    if (problem) return;
    setSubmitting(true);
    try {
      setResult(await createSalesReturn(invoiceId.trim(), buildReturnBody(input, idempotencyKey)));
      setIdempotencyKey(crypto.randomUUID());
      setLines([emptyReturnLine()]);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setFormError(formatSalesCycleError(err.statusCode, err.details.join(" | ")));
      } else {
        setFormError(loadErrorMessage(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="sales-returns-page">
        <PageHeader
          title="برگشت کالا از فروش"
          description="برگشت جزئی از حواله‌های تحویل یک صورتحساب فروش؛ یک صورتحساب برگشتی صادر و کالا و بهای تمام‌شده به انبار برمی‌گردد."
          icon={<PackageX className="size-6" aria-hidden="true" />}
        />

        {accessLoading ? (
          <p className="text-sm text-muted-foreground" role="status">
            در حال بررسی دسترسی…
          </p>
        ) : !canCreate ? (
          <ErrorNotice title="دسترسی کافی نیست" message="ثبت برگشت از فروش به دسترسی «ثبت و ویرایش» در صورتحساب نیاز دارد." />
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>ثبت برگشت</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={submit} className="flex flex-col gap-4" data-testid="return-form">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="grid min-w-0 flex-1 gap-1">
                    <Label htmlFor="return-invoice">شناسهٔ صورتحساب فروش (UUID)</Label>
                    <Input id="return-invoice" dir="ltr" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)} data-testid="return-invoice" />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="return-date">تاریخ برگشت</Label>
                    <JalaliDateInput id="return-date" value={returnDate} onChange={setReturnDate} />
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {lines.map((line, index) => (
                    <div key={index} className="flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-end" data-testid={`return-line-${index}`}>
                      <div className="grid gap-1">
                        <Label htmlFor={`return-line-id-${index}`}>شناسهٔ خط حواله</Label>
                        <Input id={`return-line-id-${index}`} inputMode="numeric" dir="ltr" value={line.deliveryLineId} onChange={(e) => setLine(index, "deliveryLineId", e.target.value)} />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor={`return-line-qty-${index}`}>مقدار برگشتی</Label>
                        <Input id={`return-line-qty-${index}`} inputMode="decimal" dir="ltr" value={line.quantity} onChange={(e) => setLine(index, "quantity", e.target.value)} />
                      </div>
                      <Button type="button" variant="outline" size="sm" disabled={lines.length === 1} onClick={() => setLines((prev) => prev.filter((_, i) => i !== index))}>
                        <Trash2 aria-hidden="true" />
                        حذف
                      </Button>
                    </div>
                  ))}
                  <div>
                    <Button type="button" variant="outline" onClick={() => setLines((prev) => [...prev, emptyReturnLine()])} data-testid="return-add-line">
                      <Plus aria-hidden="true" />
                      افزودن خط
                    </Button>
                  </div>
                </div>

                <div>
                  <Button type="submit" disabled={submitting} data-testid="return-submit">
                    {submitting ? "در حال ثبت..." : "ثبت برگشت"}
                  </Button>
                </div>
                {formError && (
                  <p className="text-sm text-destructive" role="alert" data-testid="return-error">
                    {formError}
                  </p>
                )}
              </form>
            </CardContent>
          </Card>
        )}

        {result && (
          <Card data-testid="return-result">
            <CardHeader>
              <CardTitle>برگشت ثبت شد</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-1 text-sm">
              <p>
                شمارهٔ صورتحساب برگشتی: <span dir="ltr">{result.taxInvoiceNumber}</span>
              </p>
              <p>وضعیت: {result.status}</p>
              <p>مبلغ برگشتی: {formatMoneyRial(result.finalPayable)}</p>
              <p>تعداد خطوط: {formatNumber(result.items.length)}</p>
            </CardContent>
          </Card>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
