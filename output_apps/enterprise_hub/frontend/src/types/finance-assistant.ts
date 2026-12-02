/** Contract of /enterprise-hub/assistant/finance/* (FinanceChatDto / FinanceChatResponseDto). */

import type { AssistantHistoryMessage, AssistantToolCall } from "@/types/assistant";

export type FinanceLanguage = "fa" | "de" | "en";
export type FinanceDirection = "rtl" | "ltr";

export interface FinanceContext {
  enabled: boolean;
  /** False when voice must not be used (EU routing without an EU speech provider). */
  voiceAvailable: boolean;
  language: FinanceLanguage;
  direction: FinanceDirection;
  /** ISO 4217 code of the ledger currency of the country pack. */
  currency: string;
  /** BCP 47 tag used for Intl number and date formatting. */
  numberLocale: string;
  voiceMaxBytes: number;
  voiceMaxSeconds: number;
}

export interface FinanceChatRequest {
  message: string;
  history?: AssistantHistoryMessage[];
  language?: FinanceLanguage;
}

/**
 * Cell of a table row. Columns of kind "money" carry exact decimal strings ("1234.50", never floats,
 * Toman too); "int" and "rate" columns carry numbers; "text" columns carry strings.
 */
export type FinanceCell = string | number | null;

export interface FinanceTableColumn {
  key: string;
  label: string;
  kind: "text" | "money" | "int" | "rate";
}

export interface FinanceTable {
  tool: string;
  columns: FinanceTableColumn[];
  rows: Array<Record<string, FinanceCell>>;
  currency: string;
}

/** Period, data date and currency of one tool result. */
export interface FinanceMeta {
  tool: string;
  period: { from: string; to: string; label: string } | null;
  /** Null for a configured reference value (exchange rate) that carries no date. */
  asOf: string | null;
  currency: string;
  note?: string;
}

export interface FinanceChatResponse {
  answer: string;
  toolCalls: AssistantToolCall[];
  model: string | null;
  abstained: boolean;
  unverifiedNumbers: string[];
  language: FinanceLanguage;
  direction: FinanceDirection;
  currency: string;
  numberLocale: string;
  tables: FinanceTable[];
  meta: FinanceMeta[];
}

export interface FinanceTranscribeResponse {
  text: string;
}
