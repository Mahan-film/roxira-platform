"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { AlertCircle, CheckCircle2, RotateCcw, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiClientError } from "@/lib/api/http-client";
import { createPosSale, getInvoice } from "@/lib/api/invoicing-client";
import { formatMoneyRial } from "@/lib/fa-format";
import { normaliseNumericInput, toFaDigits } from "@/lib/pos-money";
import {
  buildPosReturnPayload,
  canUseCreditRefund,
  formatPosReturnError,
} from "@/lib/pos-return";
import {
  POS_REFUND_MODE_LABELS,
  type InvoiceResponseDto,
  type PosRefundMode,
} from "@/types/invoicing";

interface PosReturnPanelProps {
  warehouseId?: number;
  isOnline: boolean;
  onSuccess?: (returnInvoice: InvoiceResponseDto) => void;
}

function makeReturnIdempotencyKey(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `pos-ret-${Date.now()}-${rand}`;
}

export function PosReturnPanel({ warehouseId, isOnline, onSuccess }: PosReturnPanelProps) {
  const [invoiceIdInput, setInvoiceIdInput] = useState("");
  const [loadingInvoice, setLoadingInvoice] = useState(false);
  const [originalInvoice, setOriginalInvoice] = useState<InvoiceResponseDto | null>(null);
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [refundMode, setRefundMode] = useState<PosRefundMode>("ORIGINAL");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdReturn, setCreatedReturn] = useState<InvoiceResponseDto | null>(null);

  async function handleLookup(e: FormEvent) {
    e.preventDefault();
    const id = invoiceIdInput.trim();
    if (!id) {
      setError("شناسهٔ صورتحساب فروش اصلی را وارد کنید.");
      return;
    }
    setLoadingInvoice(true);
    setError(null);
    setCreatedReturn(null);
    try {
      const inv = await getInvoice(id);
      setOriginalInvoice(inv);
      const initial: Record<number, string> = {};
      inv.items.forEach((_, idx) => {
        initial[idx] = "0";
      });
      setQuantities(initial);
      setRefundMode(inv.status === "PAID" ? "ORIGINAL" : "CREDIT");
    } catch (err) {
      setOriginalInvoice(null);
      setError(
        err instanceof ApiClientError
          ? err.message
          : "صورتحساب فروش یافت نشد.",
      );
    } finally {
      setLoadingInvoice(false);
    }
  }

  async function handleSubmitReturn(e: FormEvent) {
    e.preventDefault();
    if (!originalInvoice) return;
    if (!isOnline) {
      setError("ثبت برگشت از فروش نیازمند اتصال آنلاین به سرور است.");
      return;
    }

    const lines = originalInvoice.items.map((item, idx) => {
      const raw = normaliseNumericInput(quantities[idx] ?? "0").trim();
      const parsed = raw === "" ? 0 : Number(raw);
      return {
        originalLine: idx,
        description: item.description,
        soldQuantity: item.quantity,
        returnQuantity: Number.isFinite(parsed) ? parsed : -1,
      };
    });

    const built = buildPosReturnPayload({
      idempotencyKey: makeReturnIdempotencyKey(),
      invoice: originalInvoice,
      refund: refundMode,
      lines,
      warehouseId,
    });

    if (!built.ok) {
      setError(built.error);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await createPosSale(built.payload);
      setCreatedReturn(res.invoice);
      onSuccess?.(res.invoice);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(formatPosReturnError(err.statusCode, err.message));
      } else {
        setError(formatPosReturnError(undefined));
      }
    } finally {
      setSubmitting(false);
    }
  }

  const creditAllowed = originalInvoice ? canUseCreditRefund(originalInvoice) : false;

  return (
    <Card className="border-amber-500/30 bg-amber-500/5 p-4 space-y-4" data-testid="pos-return-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 pb-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-amber-800 dark:text-amber-300">
          <RotateCcw className="h-4 w-4 shrink-0" />
          <span>ثبت برگشت از فروش صندوق (POS Return)</span>
        </div>
        <span className="text-xs text-muted-foreground">
          قیمت، تخفیف و مالیات به نسبت از فروش اصلی محاسبه می‌شود
        </span>
      </div>

      <form onSubmit={(e) => void handleLookup(e)} className="flex flex-col sm:flex-row gap-2">
        <div className="flex-1 space-y-1">
          <Label htmlFor="pos-return-invoice-id" className="text-xs">
            شناسهٔ صورتحساب فروش اصلی (UUID)
          </Label>
          <Input
            id="pos-return-invoice-id"
            data-testid="pos-return-invoice-id"
            dir="ltr"
            placeholder="مثلاً 11111111-1111-4111-8111-111111111111"
            value={invoiceIdInput}
            onChange={(e) => setInvoiceIdInput(e.target.value)}
            className="text-left font-mono text-xs"
          />
        </div>
        <div className="flex items-end">
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            disabled={loadingInvoice || !isOnline}
            className="w-full sm:w-auto"
            data-testid="pos-return-lookup"
          >
            <Search className="h-4 w-4" />
            {loadingInvoice ? "در حال جستجو..." : "بارگذاری فاکتور"}
          </Button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          data-testid="pos-return-error"
          className="flex items-center gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {createdReturn && (
        <div
          data-testid="pos-return-success"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>
              سند برگشت با شماره «{toFaDigits(createdReturn.taxInvoiceNumber)}» ثبت شد.
            </span>
          </div>
          <Link
            href={`/app/invoicing/${createdReturn.id}`}
            className="underline font-medium"
          >
            مشاهده سند برگشت
          </Link>
        </div>
      )}

      {originalInvoice && (
        <form onSubmit={(e) => void handleSubmitReturn(e)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-md border bg-background p-3 text-xs">
            <div>
              <span className="text-muted-foreground">شماره فاکتور: </span>
              <span className="font-mono font-medium">{toFaDigits(originalInvoice.taxInvoiceNumber)}</span>
            </div>
            <div>
              <span className="text-muted-foreground">مشتری: </span>
              <span className="font-medium">{originalInvoice.customerName || "مشتری گذری"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">جمع کل: </span>
              <span className="font-medium">{formatMoneyRial(originalInvoice.finalPayable)}</span>
            </div>
          </div>

          <div className="space-y-2">
            <Label className="text-xs font-medium">اقلام قابل برگشت</Label>
            <div className="space-y-2">
              {originalInvoice.items.map((item, idx) => (
                <div
                  key={`${originalInvoice.id}-${idx}`}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-md border bg-background p-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <p className="font-medium truncate">{item.description}</p>
                    <p className="text-muted-foreground">
                      تعداد فروش: {toFaDigits(String(item.quantity))} — فی:{" "}
                      {formatMoneyRial(item.unitPrice)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Label htmlFor={`ret-qty-${idx}`} className="text-xs whitespace-nowrap">
                      تعداد برگشتی:
                    </Label>
                    <Input
                      id={`ret-qty-${idx}`}
                      data-testid={`pos-return-qty-${idx}`}
                      dir="ltr"
                      inputMode="decimal"
                      value={quantities[idx] ?? "0"}
                      onChange={(e) =>
                        setQuantities((prev) => ({ ...prev, [idx]: e.target.value }))
                      }
                      className="w-24 text-left font-mono text-xs h-8"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="pos-return-refund-mode" className="text-xs font-medium">
              روش تسویه برگشت
            </Label>
            <select
              id="pos-return-refund-mode"
              data-testid="pos-return-refund-mode"
              value={refundMode}
              onChange={(e) => setRefundMode(e.target.value as PosRefundMode)}
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="ORIGINAL">{POS_REFUND_MODE_LABELS.ORIGINAL}</option>
              <option value="CREDIT" disabled={!creditAllowed}>
                {POS_REFUND_MODE_LABELS.CREDIT}
                {!creditAllowed ? " (برای مشتری گذری غیرفعال)" : ""}
              </option>
            </select>
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              disabled={submitting || !isOnline}
              data-testid="pos-return-submit"
              className="w-full sm:w-auto"
            >
              <RotateCcw className="h-4 w-4" />
              {submitting ? "در حال ثبت برگشت..." : "ثبت نهایی برگشت از فروش"}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
