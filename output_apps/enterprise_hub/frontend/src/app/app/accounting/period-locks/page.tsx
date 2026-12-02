"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LockKeyhole, LockKeyholeOpen } from "lucide-react";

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
import { listPeriodLocks, lockPeriod, unlockPeriod, type PeriodLock } from "@/lib/api/period-locks-client";
import { formatJalaliDate, formatJalaliDateTime } from "@/lib/fa-format";
import {
  buildLockBody,
  lockStatusLabel,
  sortLocks,
  validateLockForm,
  validateUnlockReason,
} from "@/lib/period-locks-ui";

export default function PeriodLocksPage() {
  const { can } = useAccess();
  const canLock = can("accounting", "post");
  const canUnlock = can("accounting", "admin");

  const [locks, setLocks] = useState<PeriodLock[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [unlockId, setUnlockId] = useState<number | null>(null);
  const [unlockReason, setUnlockReason] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      setLocks(sortLocks(await listPeriodLocks(signal)));
    } catch (err) {
      if (signal?.aborted) return;
      setError(loadErrorMessage(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function submitLock(event: FormEvent) {
    event.preventDefault();
    const input = { periodStart, periodEnd, reason };
    const problem = validateLockForm(input);
    setFormError(problem);
    if (problem) return;
    setSaving(true);
    try {
      await lockPeriod(buildLockBody(input));
      setPeriodStart("");
      setPeriodEnd("");
      setReason("");
      await load();
    } catch (err) {
      setFormError(loadErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function submitUnlock(event: FormEvent) {
    event.preventDefault();
    if (unlockId === null) return;
    const problem = validateUnlockReason(unlockReason);
    setUnlockError(problem);
    if (problem) return;
    setUnlocking(true);
    try {
      await unlockPeriod(unlockId, unlockReason.trim());
      setUnlockId(null);
      setUnlockReason("");
      await load();
    } catch (err) {
      setUnlockError(loadErrorMessage(err));
    } finally {
      setUnlocking(false);
    }
  }

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="period-locks-page">
        <PageHeader
          title="قفل دوره‌های مالی"
          description="تا بازگشایی، هیچ سندی با تاریخ داخل بازهٔ قفل‌شده ثبت یا برگشت نمی‌شود. بازگشایی با دلیل و نام کاربر ثبت می‌شود."
          icon={<LockKeyhole className="size-6" aria-hidden="true" />}
        />

        {canLock && (
          <Card>
            <CardHeader>
              <CardTitle>قفل بازهٔ جدید</CardTitle>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={submitLock}
                className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end"
                data-testid="period-lock-form"
              >
                <div className="grid gap-1">
                  <Label htmlFor="lock-start">از تاریخ</Label>
                  <JalaliDateInput id="lock-start" value={periodStart} onChange={setPeriodStart} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="lock-end">تا تاریخ</Label>
                  <JalaliDateInput id="lock-end" value={periodEnd} onChange={setPeriodEnd} />
                </div>
                <div className="grid min-w-0 flex-1 gap-1">
                  <Label htmlFor="lock-reason">توضیح (اختیاری)</Label>
                  <Input
                    id="lock-reason"
                    maxLength={200}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    data-testid="period-lock-reason"
                  />
                </div>
                <Button type="submit" disabled={saving} data-testid="period-lock-submit">
                  {saving ? "در حال ثبت..." : "قفل کردن بازه"}
                </Button>
              </form>
              {formError && (
                <p className="mt-2 text-sm text-destructive" role="alert" data-testid="period-lock-form-error">
                  {formError}
                </p>
              )}
            </CardContent>
          </Card>
        )}

        <ErrorNotice title="خطا در دریافت قفل‌ها" message={error} />

        {unlockId !== null && (
          <Card data-testid="period-unlock-card">
            <CardHeader>
              <CardTitle>بازگشایی قفل</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={submitUnlock} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="grid min-w-0 flex-1 gap-1">
                  <Label htmlFor="unlock-reason">دلیل بازگشایی (دست‌کم ۵ نویسه)</Label>
                  <Input
                    id="unlock-reason"
                    maxLength={200}
                    value={unlockReason}
                    onChange={(event) => setUnlockReason(event.target.value)}
                    data-testid="period-unlock-reason"
                  />
                </div>
                <Button type="submit" variant="destructive" disabled={unlocking} data-testid="period-unlock-submit">
                  {unlocking ? "در حال ثبت..." : "تأیید بازگشایی"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setUnlockId(null);
                    setUnlockReason("");
                    setUnlockError(null);
                  }}
                >
                  انصراف
                </Button>
              </form>
              {unlockError && (
                <p className="mt-2 text-sm text-destructive" role="alert">
                  {unlockError}
                </p>
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>قفل‌ها و تاریخچهٔ بازگشایی</CardTitle>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {loading ? (
              <p className="text-sm text-muted-foreground" role="status" data-testid="period-locks-loading">
                در حال بارگذاری...
              </p>
            ) : locks.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="period-locks-empty">
                هنوز هیچ بازه‌ای قفل نشده است.
              </p>
            ) : (
              <Table data-testid="period-locks-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>بازه</TableHead>
                    <TableHead>وضعیت</TableHead>
                    <TableHead>قفل‌کننده</TableHead>
                    <TableHead>توضیح</TableHead>
                    <TableHead>بازگشایی</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {locks.map((lock) => (
                    <TableRow key={lock.id} data-testid={`period-lock-row-${lock.id}`}>
                      <TableCell className="whitespace-nowrap">
                        {formatJalaliDate(lock.periodStart)} تا {formatJalaliDate(lock.periodEnd)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={lock.active ? "default" : "secondary"}>{lockStatusLabel(lock)}</Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {lock.lockedBy}
                        <span className="block text-xs text-muted-foreground">{formatJalaliDateTime(lock.lockedAt)}</span>
                      </TableCell>
                      <TableCell>{lock.reason ?? "-"}</TableCell>
                      <TableCell>
                        {lock.active ? (
                          canUnlock ? (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setUnlockId(lock.id);
                                setUnlockError(null);
                              }}
                              data-testid={`period-unlock-${lock.id}`}
                            >
                              <LockKeyholeOpen aria-hidden="true" />
                              بازگشایی
                            </Button>
                          ) : (
                            "-"
                          )
                        ) : (
                          <span className="text-xs">
                            {lock.unlockedBy ?? ""}
                            {lock.unlockedAt ? ` — ${formatJalaliDateTime(lock.unlockedAt)}` : ""}
                            {lock.unlockReason ? ` — ${lock.unlockReason}` : ""}
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </EnterpriseRouteGuard>
  );
}
