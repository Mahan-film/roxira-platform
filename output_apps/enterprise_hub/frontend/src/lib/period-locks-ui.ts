/** Pure helpers for the period-locks page (no React, no network). */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export const UNLOCK_REASON_MIN = 5;
export const REASON_MAX = 200;

export interface PeriodLockLike {
  active: boolean;
  periodStart: string;
  periodEnd: string;
}

export function isIsoDate(value: string): boolean {
  if (!DATE_ONLY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export interface LockFormInput {
  periodStart: string;
  periodEnd: string;
  reason: string;
}

/** Returns a Persian error message, or null when the lock form may be submitted. */
export function validateLockForm(input: LockFormInput): string | null {
  if (!isIsoDate(input.periodStart)) return "تاریخ شروع بازه را وارد کنید.";
  if (!isIsoDate(input.periodEnd)) return "تاریخ پایان بازه را وارد کنید.";
  if (input.periodStart > input.periodEnd) return "تاریخ شروع نباید بعد از تاریخ پایان باشد.";
  if (input.reason.trim().length > REASON_MAX) return `توضیح حداکثر ${REASON_MAX} نویسه است.`;
  return null;
}

/** Returns a Persian error message, or null when the unlock reason is acceptable. */
export function validateUnlockReason(reason: string): string | null {
  const length = reason.trim().length;
  if (length < UNLOCK_REASON_MIN) return `دلیل بازگشایی باید دست‌کم ${UNLOCK_REASON_MIN} نویسه باشد.`;
  if (length > REASON_MAX) return `دلیل بازگشایی حداکثر ${REASON_MAX} نویسه است.`;
  return null;
}

/** Body for POST period-locks: an empty reason is omitted. */
export function buildLockBody(input: LockFormInput): { periodStart: string; periodEnd: string; reason?: string } {
  const reason = input.reason.trim();
  return reason
    ? { periodStart: input.periodStart, periodEnd: input.periodEnd, reason }
    : { periodStart: input.periodStart, periodEnd: input.periodEnd };
}

export function lockStatusLabel(lock: { active: boolean }): string {
  return lock.active ? "قفل" : "بازگشایی‌شده";
}

/** Active locks first (newest period first), then the unlock history (newest first). */
export function sortLocks<T extends PeriodLockLike>(locks: readonly T[]): T[] {
  return [...locks].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return b.periodStart.localeCompare(a.periodStart);
  });
}

/** True when `date` (yyyy-mm-dd) falls inside any active lock. */
export function isDateLocked(date: string, locks: readonly PeriodLockLike[]): boolean {
  return locks.some((lock) => lock.active && date >= lock.periodStart && date <= lock.periodEnd);
}
