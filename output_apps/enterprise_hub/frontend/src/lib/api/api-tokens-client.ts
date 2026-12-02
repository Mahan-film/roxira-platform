import { apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/enterprise-hub/api-tokens`;

/** Mirrors API_SCOPES in modules/public_api/constants/public-api.constants.ts. */
export const API_SCOPES = ["invoices:write", "invoices:read", "items:read", "parties:read", "parties:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Mirrors ApiTokenResponseDto; the token itself is never listed. */
export interface ApiToken {
  id: number;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  rateLimitPerMinute: number;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** The full token appears only in the create response and cannot be recovered later. */
export interface CreatedApiToken extends ApiToken {
  token: string;
}

export interface CreateApiTokenBody {
  name: string;
  scopes: string[];
  rateLimitPerMinute?: number;
  expiresAt?: string;
}

/** فهرست توکن‌ها — GET /enterprise-hub/api-tokens (module: security, action: admin) */
export function listApiTokens(signal?: AbortSignal): Promise<ApiToken[]> {
  return apiRequest<ApiToken[]>(BASE, { method: "GET", signal });
}

/** ساخت توکن — POST /enterprise-hub/api-tokens */
export function createApiToken(body: CreateApiTokenBody, signal?: AbortSignal): Promise<CreatedApiToken> {
  return apiRequest<CreatedApiToken>(BASE, { method: "POST", body, signal });
}

/** ابطال فوری — DELETE /enterprise-hub/api-tokens/:id */
export function revokeApiToken(id: number, signal?: AbortSignal): Promise<void> {
  return apiRequest<void>(`${BASE}/${id}`, { method: "DELETE", signal });
}
