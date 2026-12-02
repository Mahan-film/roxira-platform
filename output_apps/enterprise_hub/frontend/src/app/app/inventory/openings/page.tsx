"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Boxes, Download } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { listWarehouses } from "@/lib/api/inventory-client";
import {
  createOpeningDraft,
  deleteOpeningDraft,
  downloadOpeningTemplate,
  markOpeningReviewed,
  postOpening,
  replaceOpeningLines,
  type OpeningReview,
} from "@/lib/api/inventory-openings-client";
import { formatNumber } from "@/lib/fa-format";
import {
  STEP_LABELS,
  buildDraftBody,
  openingStep,
  parseOpeningLines,
  postBody,
  problemLabel,
  validateDraftForm,
} from "@/lib/inventory-openings-ui";
import type { Warehouse } from "@/types/inventory";

const SELECT_CLASS = "h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm";

export default function InventoryOpeningsPage() {
  const { can, loading: accessLoading } = useAccess();
  const canDraft = can("inventory", "create");
  const canPost = can("inventory", "approve");

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehousesLoading, setWarehousesLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [warehouseId, setWarehouseId] = useState("");
  const [docDate, setDocDate] = useState("");
  const [note, setNote] = useState("");
  const [linesText, setLinesText] = useState("");

  const [review, setReview] = useState<OpeningReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    listWarehouses(controller.signal)
      .then((list) => setWarehouses(list.filter((warehouse) => warehouse.isActive)))
      .catch((err) => {
        if (!controller.signal.aborted) setLoadError(loadErrorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setWarehousesLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function run(action: () => Promise<OpeningReview | void>, onDone?: (next: OpeningReview | void) => void) {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (next) setReview(next);
      onDone?.(next);
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function startDraft(event: FormEvent) {
    event.preventDefault();
    const input = { toWarehouseId: warehouseId, docDate, note };
    const problem = validateDraftForm(input);
    setError(problem);
    if (problem) return;
    void run(() => createOpeningDraft(buildDraftBody(input)));
  }

  function saveLines() {
    if (!review) return;
    const parsed = parseOpeningLines(linesText);
    if (parsed.errors.length > 0) return setError(parsed.errors.slice(0, 5).join(" | "));
    if (parsed.lines.length === 0) return setError("دست‌کم یک سطر وارد کنید.");
    void run(() => replaceOpeningLines(review.documentId, parsed.lines));
  }

  function discard() {
    if (!review) return;
    const id = review.documentId;
    void run(
      () => deleteOpeningDraft(id),
      () => {
        setReview(null);
        setLinesText("");
      },
    );
  }

  const step = review ? openingStep(review) : null;

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="openings-page">
        <PageHeader
          title="موجودی اول دوره"
          description="ثبت بازبینی‌شدهٔ موجودی آغازین انبار: پیش‌نویس، ورود سطرها، بازبینی، تأیید و ثبت نهایی. لایه‌های FIFO و سند حسابداری با هم ثبت می‌شوند."
          icon={<Boxes className="size-6" aria-hidden="true" />}
          actions={
            <Button variant="outline" onClick={() => void run(downloadOpeningTemplate)} disabled={busy} data-testid="openings-template">
              <Download aria-hidden="true" />
              فایل نمونهٔ کالاهای بدون موجودی
            </Button>
          }
        />

        <ErrorNotice title="خطا" message={error} />
        <ErrorNotice title="خطا در دریافت انبارها" message={loadError} />

        {accessLoading ? (
          <p className="text-sm text-muted-foreground" role="status">
            در حال بررسی دسترسی…
          </p>
        ) : !canDraft ? (
          <ErrorNotice title="دسترسی کافی نیست" message="ثبت موجودی اول دوره به دسترسی «ثبت و ویرایش» در کالا و انبار نیاز دارد." />
        ) : !review ? (
          <Card>
            <CardHeader>
              <CardTitle>پیش‌نویس تازه</CardTitle>
            </CardHeader>
            <CardContent>
              {warehousesLoading ? (
                <p className="text-sm text-muted-foreground" role="status" data-testid="openings-loading">
                  در حال بارگذاری انبارها...
                </p>
              ) : warehouses.length === 0 && !loadError ? (
                <p className="text-sm text-muted-foreground" data-testid="openings-empty">
                  هنوز انبار فعالی تعریف نشده است؛ ابتدا از بخش کالا و انبارداری یک انبار بسازید.
                </p>
              ) : (
                <form onSubmit={startDraft} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="draft-form">
                  <div className="grid gap-1">
                    <Label htmlFor="opening-warehouse">انبار</Label>
                    <select id="opening-warehouse" className={SELECT_CLASS} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                      <option value="">انتخاب کنید</option>
                      {warehouses.map((warehouse) => (
                        <option key={warehouse.id} value={warehouse.id}>
                          {warehouse.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="opening-date">تاریخ مبنای موجودی</Label>
                    <JalaliDateInput id="opening-date" value={docDate} onChange={setDocDate} />
                  </div>
                  <div className="grid gap-1 sm:col-span-2">
                    <Label htmlFor="opening-note">یادداشت (اختیاری)</Label>
                    <Input id="opening-note" maxLength={512} value={note} onChange={(e) => setNote(e.target.value)} />
                  </div>
                  <div>
                    <Button type="submit" disabled={busy} data-testid="draft-submit">
                      ساخت پیش‌نویس
                    </Button>
                  </div>
                </form>
              )}
            </CardContent>
          </Card>
        ) : (
          <>
            <Card data-testid="opening-review">
              <CardHeader>
                <CardTitle>
                  سند {review.docNumber} <Badge variant={review.status === "POSTED" ? "default" : "outline"}>{review.status === "POSTED" ? "ثبت‌شده" : "پیش‌نویس"}</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                {step && <p className="font-medium">{STEP_LABELS[step]}</p>}
                <p>
                  تعداد سطر: {formatNumber(review.lineCount)} — جمع ارزش: {formatNumber(review.totalValue)} — کالاهای هنوز بدون موجودی: {formatNumber(review.itemsStillWithoutStock)}
                </p>
                {review.problems.length > 0 && (
                  <ul className="flex flex-col gap-1 text-destructive" data-testid="opening-problems">
                    {review.problems.map((problem, index) => (
                      <li key={`${problem.sku}-${problem.code}-${index}`}>
                        <span dir="ltr">{problem.sku}</span>: {problemLabel(problem.code)}
                      </li>
                    ))}
                  </ul>
                )}
                {review.status === "DRAFT" && (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" disabled={busy || review.lineCount === 0 || review.reviewed || review.problems.length > 0} onClick={() => void run(() => markOpeningReviewed(review.documentId))} data-testid="opening-mark-reviewed">
                      تأیید بازبینی
                    </Button>
                    {canPost && (
                      <Button disabled={busy || !review.canPost} onClick={() => void run(() => postOpening(review.documentId, postBody(review)))} data-testid="opening-post">
                        ثبت نهایی
                      </Button>
                    )}
                    <Button variant="destructive" disabled={busy} onClick={discard} data-testid="opening-discard">
                      حذف پیش‌نویس
                    </Button>
                  </div>
                )}
                {review.status === "POSTED" && (
                  <div>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setReview(null);
                        setLinesText("");
                      }}
                    >
                      پیش‌نویس تازه
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>

            {review.status === "DRAFT" && (
              <Card>
                <CardHeader>
                  <CardTitle>سطرها (کد کالا، مقدار، بهای واحد)</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <Label htmlFor="opening-lines" className="text-xs text-muted-foreground">
                    هر سطر یک کالا؛ جداکننده کاما، نقطه‌ویرگول یا Tab. ثبت سطرها همهٔ سطرهای قبلی را جایگزین و بازبینی را پاک می‌کند.
                  </Label>
                  <Textarea id="opening-lines" dir="ltr" rows={8} value={linesText} onChange={(e) => setLinesText(e.target.value)} data-testid="opening-lines" />
                  <div>
                    <Button disabled={busy} onClick={saveLines} data-testid="opening-save-lines">
                      ثبت سطرها و بازبینی
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
          </>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
