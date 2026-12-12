"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, ArrowRightLeft, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ErrorNotice, LoadingLine } from "@/components/app/app-ui";
import {
  cancelPurchaseRequest,
  convertPurchaseRequest,
  createPurchaseRequest,
  listPurchaseRequests,
} from "@/lib/api/purchasing-client";
import { formatJalaliDate } from "@/lib/fa-format";
import { toFaDigits } from "@/lib/pos-money";
import { formatQuantity } from "@/components/purchasing/purchasing-format";
import {
  buildConvertRequestPayload,
  formatPurchaseRequestError,
  parsePurchaseRequestLinesInput,
  PURCHASE_REQUEST_STATUS_META,
  type PurchaseRequestDraftLine,
} from "@/lib/purchase-requests-ui";
import type { PurchaseOrder, PurchaseRequest } from "@/types/purchasing";

interface PurchaseRequestsPanelProps {
  canCreate: boolean;
  onConvertedToOrder?: (order: PurchaseOrder) => void;
}

export function PurchaseRequestsPanel({
  canCreate,
  onConvertedToOrder,
}: PurchaseRequestsPanelProps) {
  const [requests, setRequests] = useState<PurchaseRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [draftLines, setDraftLines] = useState<PurchaseRequestDraftLine[]>([
    { sku: "", quantity: "1" },
  ]);
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [converting, setConverting] = useState<PurchaseRequest | null>(null);
  const [supplierCode, setSupplierCode] = useState("");
  const [warehouseIdRaw, setWarehouseIdRaw] = useState("");
  const [orderDate, setOrderDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [unitPriceRials, setUnitPriceRials] = useState<Record<string, string>>({});
  const [submittingConvert, setSubmittingConvert] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const items = await listPurchaseRequests(signal);
      if (signal?.aborted) return;
      setRequests(Array.isArray(items) ? items : []);
    } catch (err) {
      if (signal?.aborted) return;
      setError(formatPurchaseRequestError(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parsePurchaseRequestLinesInput(draftLines);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    setSubmittingCreate(true);
    setError(null);
    try {
      const created = await createPurchaseRequest({ lines: parsed.lines });
      setRequests((prev) => [created, ...prev]);
      setDraftLines([{ sku: "", quantity: "1" }]);
      setShowCreate(false);
    } catch (err) {
      setError(formatPurchaseRequestError(err));
    } finally {
      setSubmittingCreate(false);
    }
  };

  const openConvert = (req: PurchaseRequest) => {
    setConverting(req);
    setError(null);
    const initialPrices: Record<string, string> = {};
    for (const line of req.lines) {
      initialPrices[line.sku] = "";
    }
    setUnitPriceRials(initialPrices);
  };

  const handleConvert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!converting) return;
    const built = buildConvertRequestPayload({
      supplierCode,
      warehouseIdRaw,
      orderDate,
      lines: converting.lines,
      unitPriceRials,
    });
    if (built.error || !built.payload) {
      setError(built.error ?? "ورودی تبدیل درخواست نامعتبر است.");
      return;
    }
    setSubmittingConvert(true);
    setError(null);
    try {
      const order = await convertPurchaseRequest(converting.id, built.payload);
      setRequests((prev) =>
        prev.map((item) =>
          item.id === converting.id ? { ...item, status: "ORDERED", orderId: order.id } : item,
        ),
      );
      setConverting(null);
      setSupplierCode("");
      setWarehouseIdRaw("");
      onConvertedToOrder?.(order);
    } catch (err) {
      setError(formatPurchaseRequestError(err));
    } finally {
      setSubmittingConvert(false);
    }
  };

  const handleCancel = async (req: PurchaseRequest) => {
    setError(null);
    try {
      const updated = await cancelPurchaseRequest(req.id);
      setRequests((prev) => prev.map((item) => (item.id === req.id ? updated : item)));
    } catch (err) {
      setError(formatPurchaseRequestError(err));
    }
  };

  return (
    <Card data-testid="purchase-requests-panel">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <div>
          <CardTitle className="text-base">درخواست‌های خرید (PR)</CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            ثبت درخواست داخلی کالا، لغو یا تبدیل مستقیم به سفارش خرید
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
            data-testid="purchase-requests-refresh"
          >
            <RefreshCw className="h-4 w-4 me-1.5" />
            بروزرسانی
          </Button>
          {canCreate && (
            <Button
              type="button"
              size="sm"
              onClick={() => setShowCreate((prev) => !prev)}
              data-testid="purchase-requests-new-btn"
            >
              <Plus className="h-4 w-4 me-1.5" />
              درخواست جدید
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error && (
          <div data-testid="purchase-requests-error">
            <ErrorNotice message={error} onRetry={() => void load()} />
          </div>
        )}

        {showCreate && (
          <form
            onSubmit={(e) => void handleCreate(e)}
            className="rounded-lg border p-4 space-y-3 bg-muted/20"
            data-testid="purchase-request-create-form"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">ایجاد درخواست خرید جدید</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDraftLines((prev) => [...prev, { sku: "", quantity: "1" }])}
                data-testid="purchase-request-add-line"
              >
                افزودن ردیف
              </Button>
            </div>
            <div className="space-y-2">
              {draftLines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <Label htmlFor={`pr-sku-${idx}`} className="text-xs">
                      کد کالا (SKU)
                    </Label>
                    <Input
                      id={`pr-sku-${idx}`}
                      value={line.sku}
                      onChange={(e) =>
                        setDraftLines((prev) =>
                          prev.map((row, rIdx) =>
                            rIdx === idx ? { ...row, sku: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="مثلاً SKU-100"
                      dir="ltr"
                      className="text-start font-mono"
                      data-testid={`purchase-request-sku-input-${idx}`}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`pr-qty-${idx}`} className="text-xs">
                      تعداد
                    </Label>
                    <Input
                      id={`pr-qty-${idx}`}
                      value={line.quantity}
                      onChange={(e) =>
                        setDraftLines((prev) =>
                          prev.map((row, rIdx) =>
                            rIdx === idx ? { ...row, quantity: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="1"
                      dir="ltr"
                      className="text-start font-mono"
                      data-testid={`purchase-request-qty-input-${idx}`}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setShowCreate(false)}
                data-testid="purchase-request-cancel-form"
              >
                انصراف
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={submittingCreate}
                data-testid="purchase-request-submit"
              >
                {submittingCreate ? "در حال ثبت..." : "ثبت درخواست"}
              </Button>
            </div>
          </form>
        )}

        {converting && (
          <form
            onSubmit={(e) => void handleConvert(e)}
            className="rounded-lg border p-4 space-y-3 bg-muted/20"
            data-testid="purchase-request-convert-form"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">
                تبدیل درخواست {toFaDigits(converting.number)} به سفارش خرید
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConverting(null)}>
                بستن
              </Button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div>
                <Label htmlFor="pr-convert-supplier" className="text-xs">
                  کد تأمین‌کننده
                </Label>
                <Input
                  id="pr-convert-supplier"
                  value={supplierCode}
                  onChange={(e) => setSupplierCode(e.target.value)}
                  placeholder="SUP-001"
                  dir="ltr"
                  className="text-start font-mono"
                  data-testid="purchase-request-supplier-input"
                />
              </div>
              <div>
                <Label htmlFor="pr-convert-wh" className="text-xs">
                  شناسه انبار (اختیاری)
                </Label>
                <Input
                  id="pr-convert-wh"
                  value={warehouseIdRaw}
                  onChange={(e) => setWarehouseIdRaw(e.target.value)}
                  placeholder="1"
                  dir="ltr"
                  className="text-start font-mono"
                  data-testid="purchase-request-warehouse-input"
                />
              </div>
              <div>
                <Label htmlFor="pr-convert-date" className="text-xs">
                  تاریخ سفارش
                </Label>
                <Input
                  id="pr-convert-date"
                  type="date"
                  value={orderDate}
                  onChange={(e) => setOrderDate(e.target.value)}
                  dir="ltr"
                  className="text-start font-mono"
                  data-testid="purchase-request-date-input"
                />
              </div>
            </div>
            <div className="space-y-2">
              {converting.lines.map((line) => (
                <div key={line.sku} className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
                  <div className="text-xs font-mono">
                    {line.sku} — تعداد: {formatQuantity(line.quantity)}
                  </div>
                  <Input
                    value={unitPriceRials[line.sku] ?? ""}
                    onChange={(e) =>
                      setUnitPriceRials((prev) => ({ ...prev, [line.sku]: e.target.value }))
                    }
                    placeholder="قیمت واحد (ریال)"
                    dir="ltr"
                    className="text-start font-mono"
                    data-testid={`purchase-request-price-input-${line.sku}`}
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="submit"
                size="sm"
                disabled={submittingConvert}
                data-testid="purchase-request-convert-submit"
              >
                {submittingConvert ? "در حال تبدیل..." : "ایجاد سفارش خرید"}
              </Button>
            </div>
          </form>
        )}

        {loading ? (
          <LoadingLine label="در حال دریافت درخواست‌های خرید..." />
        ) : requests.length === 0 ? (
          <div
            className="text-center py-6 text-sm text-muted-foreground"
            data-testid="purchase-requests-empty"
          >
            درخواست خریدی ثبت نشده است.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table data-testid="purchase-requests-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="text-start">شماره</TableHead>
                  <TableHead className="text-start">تاریخ</TableHead>
                  <TableHead className="text-start">اقلام</TableHead>
                  <TableHead className="text-start">وضعیت</TableHead>
                  <TableHead className="text-end">عملیات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {requests.map((req) => {
                  const statusMeta = PURCHASE_REQUEST_STATUS_META[req.status] ?? {
                    label: req.status,
                    variant: "outline" as const,
                  };
                  return (
                    <TableRow key={req.id} data-testid={`purchase-request-row-${req.id}`}>
                      <TableCell className="font-mono font-medium text-start">
                        {toFaDigits(req.number)}
                      </TableCell>
                      <TableCell className="text-start text-xs text-muted-foreground">
                        {formatJalaliDate(req.createdAt)}
                      </TableCell>
                      <TableCell className="text-start text-xs">
                        {req.lines.map((l) => `${l.sku} (${formatQuantity(l.quantity)})`).join("، ")}
                      </TableCell>
                      <TableCell className="text-start">
                        <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                      </TableCell>
                      <TableCell className="text-end">
                        {req.status === "OPEN" && canCreate ? (
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => openConvert(req)}
                              data-testid={`purchase-request-convert-${req.id}`}
                            >
                              <ArrowRightLeft className="h-3.5 w-3.5 me-1" />
                              تبدیل به سفارش
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => void handleCancel(req)}
                              data-testid={`purchase-request-cancel-${req.id}`}
                            >
                              <XCircle className="h-3.5 w-3.5 me-1" />
                              لغو
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
