"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Search } from "lucide-react";

import { ErrorNotice, LoadingLine } from "@/components/app/app-ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiClientError } from "@/lib/api/http-client";
import { listBackorders } from "@/lib/api/sales-client";
import { formatNumber } from "@/lib/fa-format";
import { formatBackordersError } from "@/lib/sales-backorders-ui";
import { formatSalesQuantity } from "@/components/sales/sales-format";
import { cn } from "@/lib/utils";
import type { BackorderRow } from "@/types/sales";

interface BackordersPanelProps {
  refreshKey?: number;
}

export function BackordersPanel({ refreshKey = 0 }: BackordersPanelProps) {
  const [partyFilter, setPartyFilter] = useState("");
  const [rows, setRows] = useState<BackorderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await listBackorders(partyFilter.trim() || undefined, signal);
      setRows(res.data ?? []);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (err instanceof ApiClientError) {
        setError(formatBackordersError(err.statusCode, err.details.join(" | ")));
      } else {
        setError(err instanceof Error ? err.message : "خطا در دریافت سفارش‌های بازمانده.");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [partyFilter]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshKey]);

  return (
    <Card data-testid="sales-backorders-panel">
      <CardHeader className="border-b border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CardTitle className="text-base">خطوط باز سفارش‌های فروش (Backorders)</CardTitle>
            <Badge variant="secondary" data-testid="sales-backorders-count">
              {formatNumber(rows.length)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-56">
              <Search className="pointer-events-none absolute start-3 top-2.5 size-4 text-muted-foreground" />
              <Input
                placeholder="فیلتر بر اساس کد مشتری..."
                value={partyFilter}
                onChange={(e) => setPartyFilter(e.target.value)}
                className="ps-9 text-xs"
                data-testid="sales-backorders-party-filter"
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void load()}
              data-testid="sales-backorders-refresh-btn"
            >
              <RefreshCw className={cn("me-1.5 size-3.5", loading && "animate-spin")} />
              به‌روزرسانی
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {error && (
          <div className="p-4">
            <ErrorNotice title="خطا در دریافت سفارش‌های بازمانده" message={error} />
          </div>
        )}
        <LoadingLine show={loading} />
        <div className="overflow-x-auto">
          <Table data-testid="sales-backorders-table">
            <TableHeader>
              <TableRow>
                <TableHead className="text-start">شماره سفارش</TableHead>
                <TableHead className="text-start">کد مشتری</TableHead>
                <TableHead className="text-center">شناسه کالا</TableHead>
                <TableHead className="text-end">مقدار بازمانده</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!loading && rows.length === 0 ? (
                <TableRow data-testid="sales-backorders-empty">
                  <TableCell colSpan={4} className="py-6 text-center text-sm text-muted-foreground">
                    سطر بازمانده‌ای برای تحویل وجود ندارد.
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => (
                  <TableRow
                    key={`${row.orderId}-${row.itemId}`}
                    data-testid={`sales-backorder-row-${row.orderId}-${row.itemId}`}
                  >
                    <TableCell className="font-semibold text-primary">{row.orderNumber}</TableCell>
                    <TableCell>{row.partyCode}</TableCell>
                    <TableCell className="text-center tabular-nums">
                      {formatNumber(row.itemId)}
                    </TableCell>
                    <TableCell className="text-end font-semibold tabular-nums">
                      {formatSalesQuantity(row.backorder)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
