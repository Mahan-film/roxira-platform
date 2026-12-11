"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  Lock,
  LockOpen,
  type LucideIcon,
} from "lucide-react";

import { LoadingLine, loadErrorMessage } from "@/components/app/app-ui";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  getFiscalCloseChecklist,
  listPeriodLocks,
} from "@/lib/api/accounting-reports-client";
import { formatJalaliDate } from "@/lib/fa-format";
import {
  canConfirmClose,
  mapServerCloseChecklist,
  periodLockState,
  type ChecklistItem,
} from "@/lib/fiscal-close";
import type { FiscalYear } from "@/types/accounting-reports";

interface FiscalCloseChecklistProps {
  year: FiscalYear;
  onReadyChange: (ready: boolean) => void;
}

type BadgeVariant = "secondary" | "destructive" | "outline";

const STATUS_META: Record<
  ChecklistItem["status"],
  { label: string; variant: BadgeVariant; icon: LucideIcon }
> = {
  ok: { label: "آماده", variant: "secondary", icon: CheckCircle2 },
  blocked: { label: "نیاز به اقدام", variant: "destructive", icon: AlertTriangle },
  unknown: { label: "بررسی دستی", variant: "outline", icon: CircleHelp },
};

export function FiscalCloseChecklist({ year, onReadyChange }: FiscalCloseChecklistProps) {
  const [items, setItems] = useState<ChecklistItem[] | null>(null);
  const [serverCloseable, setServerCloseable] = useState(false);
  const [lockState, setLockState] = useState<"locked" | "open" | null>(null);
  const [typed, setTyped] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const onReadyChangeRef = useRef(onReadyChange);
  onReadyChangeRef.current = onReadyChange;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    setItems(null);
    setServerCloseable(false);
    setLockState(null);
    setLoadError(null);
    setTyped("");

    const checklistReq = getFiscalCloseChecklist(year.id, controller.signal)
      .then((res) => ({
        items: mapServerCloseChecklist(res.items),
        closeable: res.closeable,
        error: null as string | null,
      }))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") {
          return { items: null, closeable: false, error: null as string | null };
        }
        return { items: null, closeable: false, error: loadErrorMessage(err) };
      });

    const locksReq = listPeriodLocks(controller.signal)
      .then((result) => ({
        state: periodLockState(result, year.startDate, year.endDate),
        error: null as string | null,
      }))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") {
          return { state: null, error: null as string | null };
        }
        return { state: "open" as const, error: loadErrorMessage(err) };
      });

    Promise.all([checklistReq, locksReq]).then(([checklistResult, lockResult]) => {
      if (cancelled) return;
      setItems(checklistResult.items);
      setServerCloseable(checklistResult.closeable);
      setLockState(lockResult.state);
      const err = checklistResult.error ?? lockResult.error;
      if (err) setLoadError(err);
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [year.id, year.startDate, year.endDate]);

  useEffect(() => {
    onReadyChange(items !== null && serverCloseable && canConfirmClose(items, typed, year.name));
  }, [items, serverCloseable, typed, year.name, onReadyChange]);

  useEffect(() => {
    return () => onReadyChangeRef.current(false);
  }, []);

  return (
    <div className="grid gap-3" data-testid="fiscal-close-checklist">
      <div className="grid gap-1">
        <p className="text-sm font-medium">
          {formatJalaliDate(year.startDate)} تا {formatJalaliDate(year.endDate)}
        </p>
        <div className="flex items-center gap-2" data-testid="fiscal-close-lock-badge">
          {lockState === "locked" && (
            <>
              <Badge variant="secondary">
                <Lock className="size-3.5" aria-hidden="true" />
                قفل
              </Badge>
              <span className="text-sm text-muted-foreground">این سال مالی قفل است</span>
            </>
          )}
          {lockState === "open" && (
            <Badge variant="outline">
              <LockOpen className="size-3.5" aria-hidden="true" />
              باز
            </Badge>
          )}
        </div>
      </div>

      {items === null && !loadError && <LoadingLine show />}

      {items !== null && (
        <div className="grid gap-2" data-testid="fiscal-close-checklist-items">
          {items.map((item) => {
            const meta = STATUS_META[item.status];
            const StatusIcon = meta.icon;
            return (
              <div
                key={item.key}
                data-testid={`fiscal-close-item-${item.key}`}
                data-status={item.status}
                className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3"
              >
                <Badge variant={meta.variant}>
                  <StatusIcon className="size-3.5" aria-hidden="true" />
                  {meta.label}
                </Badge>
                <span className="font-bold">{item.label}</span>
                <span className="text-sm text-muted-foreground">{item.detail}</span>
              </div>
            );
          })}
        </div>
      )}

      <div className="grid gap-1">
        <Label htmlFor="fiscal-close-typed">برای تأیید، نام سال مالی را تایپ کنید</Label>
        <Input
          id="fiscal-close-typed"
          data-testid="fiscal-close-confirm-input"
          dir="auto"
          value={typed}
          placeholder={year.name}
          aria-describedby="fiscal-close-hint"
          onChange={(event) => setTyped(event.target.value)}
        />
        <p id="fiscal-close-hint" className="text-sm text-muted-foreground">
          نام سال: {year.name}
        </p>
      </div>

      {loadError && (
        <p role="alert" data-testid="fiscal-close-error" className="text-sm text-destructive">
          {loadError}
        </p>
      )}
    </div>
  );
}
