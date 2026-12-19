"use client";

import { useEffect, useState, type FormEvent } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiClientError } from "@/lib/api/http-client";
import { createInvoiceFromDelivery } from "@/lib/api/sales-client";
import { formatMoneyRial } from "@/lib/fa-format";
import {
  buildInvoiceFromDeliveryPayload,
  formatBackordersError,
  type InvoiceDeliveryLineDraft,
} from "@/lib/sales-backorders-ui";
import { formatSalesQuantity } from "@/components/sales/sales-format";
import type { InvoiceFromDeliveryResponse, SalesDelivery } from "@/types/sales";

interface InvoiceFromDeliveryDrawerProps {
  delivery: SalesDelivery | null;
  open: boolean;
  onClose: () => void;
  onCreated?: (invoice: InvoiceFromDeliveryResponse) => void;
}

const todayIso = () => new Date().toISOString().slice(0, 10);

export function InvoiceFromDeliveryDrawer({
  delivery,
  open,
  onClose,
  onCreated,
}: InvoiceFromDeliveryDrawerProps) {
  const [invoiceDate, setInvoiceDate] = useState(todayIso);
  const [lines, setLines] = useState<InvoiceDeliveryLineDraft[]>([]);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<InvoiceFromDeliveryResponse | null>(null);

  useEffect(() => {
    if (!delivery) {
      setLines([]);
      setResult(null);
      setError(null);
      return;
    }
    setLines(
      (delivery.lines ?? []).map((l) => ({
        deliveryLineId: l.id,
        sku: l.sku || `کالا #${l.itemId}`,
        deliveredQty: l.quantity,
        quantity: String(l.quantity),
      })),
    );
    setResult(null);
    setError(null);
    setIdempotencyKey(crypto.randomUUID());
  }, [delivery]);

  if (!delivery) return null;

  const updateQty = (idx: number, val: string) => {
    setLines((prev) => prev.map((item, i) => (i === idx ? { ...item, quantity: val } : item)));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const built = buildInvoiceFromDeliveryPayload({
      invoiceDate,
      idempotencyKey,
      lines,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setSubmitting(true);
    try {
      const res = await createInvoiceFromDelivery(built.payload);
      setResult(res);
      setIdempotencyKey(crypto.randomUUID());
      onCreated?.(res);
    } catch (err: unknown) {
      if (err instanceof ApiClientError) {
        setError(formatBackordersError(err.statusCode, err.details.join(" | ")));
      } else {
        setError(err instanceof Error ? err.message : "خطا در صدور صورتحساب از حواله.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={`صدور مستقیم صورتحساب از حواله ${delivery.number}`}
      description={`مشتری: ${delivery.partyCode} | بهای تمام‌شده قبلاً در حواله ثبت شده است`}
      size="xl"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex flex-col gap-5"
        data-testid="invoice-from-delivery-form"
      >
        {error && (
          <Alert variant="destructive" data-testid="invoice-from-delivery-error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {result && (
          <Alert data-testid="invoice-from-delivery-result">
            <AlertDescription>
              صورتحساب <span className="font-bold" dir="ltr">{result.taxInvoiceNumber}</span> به مبلغ{" "}
              {formatMoneyRial(result.finalPayable)} صادر شد.
            </AlertDescription>
          </Alert>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ifd-date">تاریخ صورتحساب *</Label>
            <JalaliDateInput id="ifd-date" value={invoiceDate} onChange={setInvoiceDate} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>کد مشتری</Label>
            <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm font-medium">
              {delivery.partyCode}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-border">
          <Table data-testid="invoice-from-delivery-lines-table">
            <TableHeader>
              <TableRow>
                <TableHead className="text-start">کالا (SKU)</TableHead>
                <TableHead className="text-center">مقدار تحویل‌شده</TableHead>
                <TableHead className="text-end w-40">مقدار صورتحساب *</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={3} className="py-4 text-center text-xs text-muted-foreground">
                    سطری در این حواله ثبت نشده است.
                  </TableCell>
                </TableRow>
              ) : (
                lines.map((l, idx) => (
                  <TableRow key={l.deliveryLineId}>
                    <TableCell className="font-medium">{l.sku}</TableCell>
                    <TableCell className="text-center tabular-nums">
                      {formatSalesQuantity(l.deliveredQty)}
                    </TableCell>
                    <TableCell className="text-end">
                      <Input
                        dir="ltr"
                        inputMode="decimal"
                        value={l.quantity}
                        onChange={(e) => updateQty(idx, e.target.value)}
                        data-testid={`invoice-from-delivery-qty-${l.deliveryLineId}`}
                        className="h-8 text-center text-xs tabular-nums"
                      />
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={submitting}>
            بستن
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={submitting || lines.length === 0}
            data-testid="invoice-from-delivery-submit-btn"
          >
            {submitting ? "در حال صدور..." : "صدور صورتحساب از حواله"}
          </Button>
        </div>
      </form>
    </Drawer>
  );
}
