import type { ApiToken, CreateApiTokenBody } from "./api/api-tokens-client.ts";

/** Pure helpers for the API-tokens page (no React, no network). */

export const SCOPE_LABELS: Record<string, string> = {
  "invoices:write": "صدور صورتحساب",
  "invoices:read": "خواندن صورتحساب‌ها",
  "items:read": "خواندن کالاها",
  "parties:read": "خواندن طرف‌حساب‌ها",
  "parties:write": "ثبت و ویرایش طرف‌حساب‌ها",
};

export const MAX_RATE_LIMIT = 6000;

export function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope;
}

export type TokenState = "active" | "revoked" | "expired";

export function tokenState(token: Pick<ApiToken, "revokedAt" | "expiresAt">, now: Date = new Date()): TokenState {
  if (token.revokedAt) return "revoked";
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= now.getTime()) return "expired";
  return "active";
}

export const STATE_LABELS: Record<TokenState, string> = {
  active: "فعال",
  revoked: "باطل‌شده",
  expired: "منقضی‌شده",
};

export interface TokenFormInput {
  name: string;
  scopes: string[];
  rateLimit: string;
  /** Gregorian yyyy-mm-dd or "" for no expiry. */
  expiresOn: string;
}

/** Returns a Persian error message, or null when the form may be submitted. */
export function validateTokenForm(input: TokenFormInput, now: Date = new Date()): string | null {
  const name = input.name.trim();
  if (!name) return "نام توکن را وارد کنید.";
  if (name.length > 120) return "نام توکن حداکثر ۱۲۰ نویسه است.";
  if (input.scopes.length === 0) return "دست‌کم یک دسترسی انتخاب کنید.";
  const rate = input.rateLimit.trim();
  if (rate) {
    if (!/^[1-9]\d*$/.test(rate) || Number(rate) > MAX_RATE_LIMIT) return `سقف درخواست باید عددی بین ۱ تا ${MAX_RATE_LIMIT} باشد.`;
  }
  if (input.expiresOn) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.expiresOn)) return "تاریخ انقضا معتبر نیست.";
    if (new Date(`${input.expiresOn}T23:59:59Z`).getTime() <= now.getTime()) return "تاریخ انقضا باید در آینده باشد.";
  }
  return null;
}

export function buildTokenBody(input: TokenFormInput): CreateApiTokenBody {
  const rate = input.rateLimit.trim();
  return {
    name: input.name.trim(),
    scopes: input.scopes,
    ...(rate ? { rateLimitPerMinute: Number(rate) } : {}),
    ...(input.expiresOn ? { expiresAt: `${input.expiresOn}T23:59:59Z` } : {}),
  };
}

export function toggleScope(scopes: readonly string[], scope: string): string[] {
  return scopes.includes(scope) ? scopes.filter((s) => s !== scope) : [...scopes, scope];
}
