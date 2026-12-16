export type EventWaitPriority = 'low' | 'normal' | 'high' | 'critical';
export type EventTimeoutStrategy = 'fail' | 'compensate' | 'fallback';

export type EventWaitPolicy<TFallback = unknown> = {
  eventKey: string;
  priority: EventWaitPriority;
  deadlineAtMs: number;
  onTimeout: EventTimeoutStrategy;
  fallbackValue?: TFallback;
};

export type EventWaitDecision<TPayload = unknown, TFallback = unknown> =
  | { action: 'arrived'; payload: TPayload }
  | { action: 'wait'; remainingMs: number; priority: EventWaitPriority }
  | { action: 'timeout-fallback'; value: TFallback }
  | { action: 'timeout-compensate'; reason: string }
  | { action: 'timeout-fail'; reason: string };

const PRIORITY_WEIGHT: Record<EventWaitPriority, number> = {
  low: 1,
  normal: 2,
  high: 3,
  critical: 4,
};

export function compareEventPriority(a: EventWaitPriority, b: EventWaitPriority): number {
  return PRIORITY_WEIGHT[b] - PRIORITY_WEIGHT[a];
}

export function resolveEventWaitState<TPayload, TFallback>(
  policy: EventWaitPolicy<TFallback>,
  nowMs: number,
  arrivedPayload: TPayload | null | undefined,
): EventWaitDecision<TPayload, TFallback> {
  if (arrivedPayload !== null && arrivedPayload !== undefined) {
    return { action: 'arrived', payload: arrivedPayload };
  }
  const deadlineIso = Number.isFinite(policy.deadlineAtMs) ? new Date(policy.deadlineAtMs).toISOString() : 'unbounded';
  if (Number.isFinite(policy.deadlineAtMs)) {
    const remaining = policy.deadlineAtMs - nowMs;
    if (remaining > 0) {
      return { action: 'wait', remainingMs: remaining, priority: policy.priority };
    }
  }
  const reason = `Event "${policy.eventKey}" (priority=${policy.priority}) exceeded deadline ${deadlineIso}`;
  if (policy.onTimeout === 'fallback') return { action: 'timeout-fallback', value: policy.fallbackValue as TFallback };
  if (policy.onTimeout === 'compensate') return { action: 'timeout-compensate', reason };
  return { action: 'timeout-fail', reason };
}
