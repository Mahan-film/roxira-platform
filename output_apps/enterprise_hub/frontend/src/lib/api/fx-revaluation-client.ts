import { apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/enterprise-hub/currency`;

export type ForeignCurrency = "USD" | "EUR" | "AED" | "TRY" | "CNY" | "OMR" | "GBP";

/** Mirrors ForeignAccountBalanceDto (modules/currency/dto/revaluation.dto.ts); every amount is an integer string in minor units. */
export interface ForeignAccountBalanceBody {
  accountCode: string;
  accountName: string;
  currency: ForeignCurrency;
  foreignAmountMinor: string;
  bookValueRialMinor: string;
  rateRialPerUnit?: string;
  isLiability?: boolean;
}

export interface RevaluationBody {
  period: string;
  date: string;
  balances: ForeignAccountBalanceBody[];
}

export interface RevaluationItem {
  accountCode: string;
  accountName: string;
  currency: string;
  foreignAmountMinor: string;
  rateRialPerUnit: string;
  currentValueRialMinor: string;
  bookValueRialMinor: string;
  diffRialMinor: string;
  type: "gain" | "loss" | "neutral";
  isLiability: boolean;
  gainMinor: string;
  lossMinor: string;
}

export interface RevaluationPlan {
  period: string;
  totalGainMinor: string;
  totalLossMinor: string;
  netImpactMinor: string;
  items: RevaluationItem[];
  voucherLines: Array<{ accountCode: string; description: string; debitMinor: string; creditMinor: string }>;
}

export interface RevaluationResult {
  plan: RevaluationPlan;
  postingResults: unknown[];
}

/** ثبت سند تسعیر ارز پایان دوره — POST /enterprise-hub/currency/revaluation (module: accounting, action: post) */
export function postRevaluation(body: RevaluationBody, signal?: AbortSignal): Promise<RevaluationResult> {
  return apiRequest<RevaluationResult>(`${BASE}/revaluation`, { method: "POST", body, signal });
}
