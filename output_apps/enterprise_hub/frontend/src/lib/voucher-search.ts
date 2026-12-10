import type { JournalEntryStatus, QueryJournalEntryDto } from "@/types/accounting";

/** Matches backend QueryJournalEntryDto AMOUNT regex. */
const AMOUNT_RE = /^\d{1,16}(\.\d{1,2})?$/;

export interface VoucherSearchFilters {
  entryNumber: string;
  text: string;
  status: JournalEntryStatus | "";
  fromDate: string;
  toDate: string;
  accountCode: string;
  partyCode: string;
  minAmount: string;
  maxAmount: string;
}

export const EMPTY_VOUCHER_FILTERS: VoucherSearchFilters = {
  entryNumber: "",
  text: "",
  status: "",
  fromDate: "",
  toDate: "",
  accountCode: "",
  partyCode: "",
  minAmount: "",
  maxAmount: "",
};

/** Converts Persian/Arabic digits to ASCII and removes thousands separators. */
export function normalizeAmountInput(raw: string): string {
  return raw
    .trim()
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[,٬\s]/g, "");
}

export function isValidAmountInput(raw: string): boolean {
  const normalized = normalizeAmountInput(raw);
  return normalized === "" || AMOUNT_RE.test(normalized);
}

export function buildVoucherQuery(
  filters: VoucherSearchFilters,
  page: number,
  limit: number,
): QueryJournalEntryDto {
  const query: QueryJournalEntryDto = { page, limit };
  const entryNumber = filters.entryNumber.trim();
  const text = filters.text.trim();
  const accountCode = filters.accountCode.trim();
  const partyCode = filters.partyCode.trim();
  const minAmount = normalizeAmountInput(filters.minAmount);
  const maxAmount = normalizeAmountInput(filters.maxAmount);

  if (entryNumber) query.entryNumber = entryNumber;
  if (text) query.text = text;
  if (filters.status) query.status = filters.status;
  if (filters.fromDate) query.fromDate = filters.fromDate;
  if (filters.toDate) query.toDate = filters.toDate;
  if (accountCode) query.accountCode = accountCode;
  if (partyCode) query.partyCode = partyCode;
  if (minAmount && AMOUNT_RE.test(minAmount)) query.minAmount = minAmount;
  if (maxAmount && AMOUNT_RE.test(maxAmount)) query.maxAmount = maxAmount;

  return query;
}

export function countActiveVoucherFilters(filters: VoucherSearchFilters): number {
  let count = 0;
  if (filters.entryNumber.trim()) count += 1;
  if (filters.text.trim()) count += 1;
  if (filters.status) count += 1;
  if (filters.fromDate) count += 1;
  if (filters.toDate) count += 1;
  if (filters.accountCode.trim()) count += 1;
  if (filters.partyCode.trim()) count += 1;
  if (normalizeAmountInput(filters.minAmount)) count += 1;
  if (normalizeAmountInput(filters.maxAmount)) count += 1;
  return count;
}
