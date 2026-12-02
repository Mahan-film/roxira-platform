import type { ApprovalRequestStatus } from "./api/approvals-client.ts";

/** Pure helpers for the approvals page (no React, no network). */

export const STATUS_LABELS: Record<ApprovalRequestStatus, string> = {
  PENDING: "در انتظار تأیید",
  APPROVED: "تأییدشده",
  REJECTED: "ردشده",
  CANCELLED: "لغوشده",
  EXPIRED: "منقضی‌شده",
};

export const STATUS_FILTERS: ReadonlyArray<{ value: ApprovalRequestStatus | ""; label: string }> = [
  { value: "", label: "همهٔ وضعیت‌ها" },
  { value: "PENDING", label: STATUS_LABELS.PENDING },
  { value: "APPROVED", label: STATUS_LABELS.APPROVED },
  { value: "REJECTED", label: STATUS_LABELS.REJECTED },
  { value: "CANCELLED", label: STATUS_LABELS.CANCELLED },
  { value: "EXPIRED", label: STATUS_LABELS.EXPIRED },
];

const RESOURCE_LABELS: Record<string, string> = {
  policy_change: "تغییر قاعدهٔ حفاظتی",
  journal_entry: "سند حسابداری",
  invoice: "صورتحساب",
  payment: "پرداخت",
  purchase_order: "سفارش خرید",
};

/** Persian label for a resource type; unknown types are shown as-is. */
export function resourceTypeLabel(type: string): string {
  return RESOURCE_LABELS[type] ?? type;
}

export function statusLabel(status: ApprovalRequestStatus): string {
  return STATUS_LABELS[status] ?? status;
}

export function statusVariant(status: ApprovalRequestStatus): "default" | "secondary" | "destructive" | "outline" {
  if (status === "PENDING") return "outline";
  if (status === "APPROVED") return "default";
  if (status === "REJECTED") return "destructive";
  return "secondary";
}

/** "مرحلهٔ 2 از 3" while pending; a finished request has no current step to show. */
export function stepProgress(request: { status: ApprovalRequestStatus; currentStep: number; totalSteps: number }): string {
  if (request.status !== "PENDING") return "-";
  return `مرحلهٔ ${request.currentStep} از ${request.totalSteps}`;
}

/** The maker never decides their own request (maker-checker); the server enforces it, the UI only hides the buttons. */
export function canShowDecide(
  request: { status: ApprovalRequestStatus; requestedBy: string },
  userId: string | null | undefined,
): boolean {
  return request.status === "PENDING" && !!userId && request.requestedBy !== userId;
}

export function pendingCount(requests: ReadonlyArray<{ status: ApprovalRequestStatus }>): number {
  return requests.filter((request) => request.status === "PENDING").length;
}

export interface RuleFormInput {
  resourceType: string;
  stepOrder: string;
  minAmountMinor: string;
  maxAmountMinor: string;
  approverRole: string;
}

const DIGITS = /^\d+$/;

/** Returns a Persian error message, or null when the approval-rule form may be submitted. */
export function validateRuleForm(input: RuleFormInput): string | null {
  if (!input.resourceType.trim()) return "نوع منبع را وارد کنید.";
  if (!/^[1-9]\d*$/.test(input.stepOrder.trim())) return "شمارهٔ مرحله باید عدد صحیح مثبت باشد.";
  if (!input.approverRole.trim()) return "نقش تأییدکننده را وارد کنید.";
  const min = input.minAmountMinor.trim();
  const max = input.maxAmountMinor.trim();
  if (min && !DIGITS.test(min)) return "حداقل مبلغ باید عدد صحیح باشد.";
  if (max && !DIGITS.test(max)) return "سقف مبلغ باید عدد صحیح باشد.";
  if (min && max && BigInt(min) > BigInt(max)) return "حداقل مبلغ نباید از سقف بیشتر باشد.";
  return null;
}

export function buildRuleBody(input: RuleFormInput): {
  resourceType: string;
  stepOrder: number;
  minAmountMinor?: string;
  maxAmountMinor?: string;
  approverRole: string;
} {
  const min = input.minAmountMinor.trim();
  const max = input.maxAmountMinor.trim();
  return {
    resourceType: input.resourceType.trim(),
    stepOrder: Number(input.stepOrder.trim()),
    ...(min ? { minAmountMinor: min } : {}),
    ...(max ? { maxAmountMinor: max } : {}),
    approverRole: input.approverRole.trim(),
  };
}
