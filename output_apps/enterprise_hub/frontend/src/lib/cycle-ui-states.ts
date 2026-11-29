export type CycleUiStateKind = "loading" | "empty" | "locked_period" | "error" | "ready";

export interface CycleUiStateInput {
  loading: boolean;
  itemCount: number;
  errorMessage: string | null;
  errorStatusCode?: number;
}

export interface CycleUiStateResult {
  kind: CycleUiStateKind;
  message: string | null;
}

const PERSIAN_DIGITS = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"] as const;

/**
 * Converts ASCII digits 0-9 to Persian digits for RTL UI labels and counts.
 */
export function toPersianDigits(value: string | number): string {
  return String(value).replace(/[0-9]/g, (d) => PERSIAN_DIGITS[Number(d)]);
}

/**
 * Classifies list/action UI states consistently across `/app/sales`, `/app/purchasing`,
 * and `/app/invoicing/pos`, giving HTTP 423 locked-period errors a dedicated Persian notice.
 */
export function resolveCycleUiState(input: CycleUiStateInput): CycleUiStateResult {
  if (input.loading) {
    return { kind: "loading", message: null };
  }
  if (input.errorStatusCode === 423) {
    return {
      kind: "locked_period",
      message: "دوره مالی قفل است و امکان ثبت یا تغییر سند در این تاریخ وجود ندارد.",
    };
  }
  if (input.errorMessage && input.errorMessage.trim().length > 0) {
    return { kind: "error", message: input.errorMessage.trim() };
  }
  if (input.itemCount === 0) {
    return { kind: "empty", message: "موردی برای نمایش ثبت نشده است." };
  }
  return { kind: "ready", message: null };
}
