import { apiRequest } from "@/lib/api/http-client";
import {
  API_PROXY_BASE_PATH,
  ASSISTANT_RESOURCE_PATH,
  TENANTS_RESOURCE_PATH,
} from "@/lib/api/config";
import type { ApiToken } from "@/lib/api/api-tokens-client";
import type { AuditEntry } from "@/types/access";
import type { FinanceContext } from "@/types/finance-assistant";
import type { TenantMe } from "@/types/tenants";

// Same-origin proxy via next.config.ts rewrites. No secret, key, or token ever ships to the browser.
const ASSISTANT_BASE = `${API_PROXY_BASE_PATH}/${ASSISTANT_RESOURCE_PATH}`;
const TENANTS_BASE = `${API_PROXY_BASE_PATH}/${TENANTS_RESOURCE_PATH}`;
const API_TOKENS_BASE = `${API_PROXY_BASE_PATH}/enterprise-hub/api-tokens`;
const AUDIT_BASE = `${API_PROXY_BASE_PATH}/org/audit`;

export interface AssistantStatus {
  enabled: boolean;
}

/** GET /enterprise-hub/assistant/status (tenant-scoped via JWT). */
export function fetchAiAssistantStatus(signal?: AbortSignal): Promise<AssistantStatus> {
  return apiRequest<AssistantStatus>(`${ASSISTANT_BASE}/status`, {
    method: "GET",
    signal,
  });
}

/** GET /enterprise-hub/assistant/finance/context (requires assistant:read). */
export function fetchAiFinanceContext(signal?: AbortSignal): Promise<FinanceContext> {
  return apiRequest<FinanceContext>(`${ASSISTANT_BASE}/finance/context`, {
    method: "GET",
    signal,
  });
}

/** GET /tenants/me (current tenant settings including noEmployeeTelemetry). */
export function fetchAiTenantContext(signal?: AbortSignal): Promise<TenantMe> {
  return apiRequest<TenantMe>(`${TENANTS_BASE}/me`, {
    method: "GET",
    signal,
  });
}

/**
 * GET /enterprise-hub/api-tokens (requires security:admin).
 * Returns token metadata only — raw token values are never listed.
 */
export function fetchAiApiTokens(signal?: AbortSignal): Promise<ApiToken[]> {
  return apiRequest<ApiToken[]>(API_TOKENS_BASE, {
    method: "GET",
    signal,
  });
}

/** GET /org/audit (requires audit:read). */
export function fetchAiAuditEntries(
  limit = 50,
  signal?: AbortSignal,
): Promise<{ items: AuditEntry[]; nextBefore: string | null }> {
  return apiRequest<{ items: AuditEntry[]; nextBefore: string | null }>(AUDIT_BASE, {
    method: "GET",
    searchParams: { limit },
    signal,
  });
}
