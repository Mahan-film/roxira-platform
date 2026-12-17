import { apiRequest } from "@/lib/api/http-client";
import { ACCOUNTING_RESOURCE_PATH, API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/${ACCOUNTING_RESOURCE_PATH}/period-locks`;

/** Mirrors PeriodLockResponseDto (modules/accounting/dto/period-lock.dto.ts). */
export interface PeriodLock {
  id: number;
  periodStart: string;
  periodEnd: string;
  reason: string | null;
  lockedBy: string;
  lockedAt: string;
  active: boolean;
  unlockedAt: string | null;
  unlockedBy: string | null;
  unlockReason: string | null;
}

export interface LockPeriodBody {
  periodStart: string;
  periodEnd: string;
  reason?: string;
}

/** فهرست قفل‌های دوره — GET /enterprise-hub/accounting/period-locks */
export function listPeriodLocks(signal?: AbortSignal): Promise<PeriodLock[]> {
  return apiRequest<PeriodLock[]>(BASE, { method: "GET", signal });
}

/** قفل یک بازه — POST /enterprise-hub/accounting/period-locks (action: post) */
export function lockPeriod(body: LockPeriodBody, signal?: AbortSignal): Promise<PeriodLock> {
  return apiRequest<PeriodLock>(BASE, { method: "POST", body, signal });
}

/** بازگشایی قفل با دلیل — POST /enterprise-hub/accounting/period-locks/:id/unlock (action: admin) */
export function unlockPeriod(id: number, reason: string, signal?: AbortSignal): Promise<PeriodLock> {
  return apiRequest<PeriodLock>(`${BASE}/${id}/unlock`, { method: "POST", body: { reason }, signal });
}
