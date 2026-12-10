import { apiRequest, apiRequestText } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH, INVENTORY_RESOURCE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/${INVENTORY_RESOURCE_PATH}/openings`;

export type OpeningProblemCode = "UNKNOWN_SKU" | "DUPLICATE_SKU" | "BAD_QUANTITY" | "MISSING_COST" | "ALREADY_HAS_STOCK";

export interface OpeningProblem {
  sku: string;
  code: OpeningProblemCode;
  message: string;
}

/** Mirrors OpeningReviewDto (modules/inventory/dto/opening-balance.dto.ts). */
export interface OpeningReview {
  documentId: number;
  docNumber: string;
  status: "DRAFT" | "POSTED";
  docDate: string;
  warehouseId: number;
  lineCount: number;
  totalValue: number;
  itemsStillWithoutStock: number;
  problems: OpeningProblem[];
  reviewed: boolean;
  canPost: boolean;
}

export interface OpeningLineBody {
  sku: string;
  quantity: number;
  unitCost: number;
}

export interface CreateOpeningDraftBody {
  toWarehouseId: number;
  docDate: string;
  note?: string;
}

/** پیش‌نویس تازه — POST /enterprise-hub/inventory/openings */
export function createOpeningDraft(body: CreateOpeningDraftBody, signal?: AbortSignal): Promise<OpeningReview> {
  return apiRequest<OpeningReview>(BASE, { method: "POST", body, signal });
}

/** بازبینی — GET /enterprise-hub/inventory/openings/:id */
export function getOpeningReview(id: number, signal?: AbortSignal): Promise<OpeningReview> {
  return apiRequest<OpeningReview>(`${BASE}/${id}`, { method: "GET", signal });
}

/** جایگزینی همهٔ سطرها — PUT /enterprise-hub/inventory/openings/:id/lines */
export function replaceOpeningLines(id: number, lines: OpeningLineBody[], signal?: AbortSignal): Promise<OpeningReview> {
  return apiRequest<OpeningReview>(`${BASE}/${id}/lines`, { method: "PUT", body: { lines }, signal });
}

/** تأیید بازبینی — POST /enterprise-hub/inventory/openings/:id/review */
export function markOpeningReviewed(id: number, signal?: AbortSignal): Promise<OpeningReview> {
  return apiRequest<OpeningReview>(`${BASE}/${id}/review`, { method: "POST", signal });
}

/** ثبت نهایی (action: approve) — POST /enterprise-hub/inventory/openings/:id/post */
export function postOpening(id: number, body: { lineCount: number; totalValue: number }, signal?: AbortSignal): Promise<OpeningReview> {
  return apiRequest<OpeningReview>(`${BASE}/${id}/post`, { method: "POST", body, signal });
}

/** حذف پیش‌نویس ثبت‌نشده — DELETE /enterprise-hub/inventory/openings/:id */
export function deleteOpeningDraft(id: number, signal?: AbortSignal): Promise<void> {
  return apiRequest<void>(`${BASE}/${id}`, { method: "DELETE", signal });
}

/** فایل CSV کالاهای بدون موجودی — GET /enterprise-hub/inventory/openings/template */
export async function downloadOpeningTemplate(): Promise<void> {
  const text = await apiRequestText(`${BASE}/template`);
  const url = URL.createObjectURL(new Blob(["﻿", text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "opening-balance-template.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
