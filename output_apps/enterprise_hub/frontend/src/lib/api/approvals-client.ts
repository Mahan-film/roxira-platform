import { apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/approvals`;

export type ApprovalRequestStatus = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED" | "EXPIRED";
export type ApprovalDecisionKind = "APPROVED" | "REJECTED" | "ESCALATED";

/** Mirrors ApprovalStepSnapshot (modules/approvals/dto/approvals.dto.ts). */
export interface ApprovalStepSnapshot {
  stepOrder: number;
  approverRole: string;
  approverUserId: string | null;
  minAmountMinor: string;
  maxAmountMinor: string | null;
  escalationAfterMinutes: number | null;
  escalateToRole: string | null;
  requireDistinctApprover: boolean;
}

export interface ApprovalStepDecision {
  id: string;
  requestId: string;
  stepOrder: number;
  decision: ApprovalDecisionKind;
  actorUserId: string;
  actorRole: string;
  delegatedFromUserId: string | null;
  comment: string | null;
  decidedAt: string;
}

export interface ApprovalRequest {
  id: string;
  resourceType: string;
  resourceId: string;
  amountMinor: string;
  requestedBy: string;
  requestedByRole: string;
  status: ApprovalRequestStatus;
  currentStep: number;
  totalSteps: number;
  stepsSnapshot: ApprovalStepSnapshot[];
  payload: Record<string, unknown>;
  escalationDueAt: string | null;
  escalatedCount: number;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  decisions?: ApprovalStepDecision[];
}

export interface ApprovalRule {
  id: string;
  resourceType: string;
  stepOrder: number;
  minAmountMinor: string;
  maxAmountMinor: string | null;
  approverRole: string;
  approverUserId: string | null;
  escalationAfterMinutes: number | null;
  escalateToRole: string | null;
  requireDistinctApprover: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRuleBody {
  resourceType: string;
  stepOrder: number;
  minAmountMinor?: string;
  maxAmountMinor?: string | null;
  approverRole: string;
  requireDistinctApprover?: boolean;
  active?: boolean;
}

export interface DecideBody {
  decision: "APPROVED" | "REJECTED";
  comment?: string;
}

/** فهرست درخواست‌های تأیید — GET /approvals/requests */
export function listApprovalRequests(status?: ApprovalRequestStatus, signal?: AbortSignal): Promise<ApprovalRequest[]> {
  return apiRequest<ApprovalRequest[]>(`${BASE}/requests`, { method: "GET", searchParams: { status }, signal });
}

/** جزئیات یک درخواست همراه تصمیم‌ها — GET /approvals/requests/:id */
export function getApprovalRequest(id: string, signal?: AbortSignal): Promise<ApprovalRequest> {
  return apiRequest<ApprovalRequest>(`${BASE}/requests/${encodeURIComponent(id)}`, { method: "GET", signal });
}

/** تأیید یا رد مرحلهٔ جاری — POST /approvals/requests/:id/decide */
export function decideApprovalRequest(id: string, body: DecideBody, signal?: AbortSignal): Promise<ApprovalRequest> {
  return apiRequest<ApprovalRequest>(`${BASE}/requests/${encodeURIComponent(id)}/decide`, { method: "POST", body, signal });
}

/** فهرست مراحل و سقف‌های تأیید — GET /approvals/rules */
export function listApprovalRules(resourceType?: string, signal?: AbortSignal): Promise<ApprovalRule[]> {
  return apiRequest<ApprovalRule[]>(`${BASE}/rules`, { method: "GET", searchParams: { resourceType }, signal });
}

/** تعریف یا ویرایش یک مرحله — POST /approvals/rules (action: admin) */
export function upsertApprovalRule(body: ApprovalRuleBody, signal?: AbortSignal): Promise<ApprovalRule> {
  return apiRequest<ApprovalRule>(`${BASE}/rules`, { method: "POST", body, signal });
}
