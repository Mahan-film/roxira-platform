import { parseCsv } from '../../parsers/csv.parser';
import { normaliseKey } from '../../normaliser/normalise';

export type PresetVendor = 'sepidar' | 'rahkaran' | 'mahak';

export interface ParsedPresetVoucherRow {
  voucherNo: string;
  date: string;
  accountCode: string;
  description: string;
  debitRial: string;
  creditRial: string;
}

export interface ParsedPresetFixture {
  vendor: PresetVendor;
  headers: string[];
  rows: ParsedPresetVoucherRow[];
}

interface PresetColumnMap {
  voucherNo: string[];
  date: string[];
  accountCode: string[];
  description: string[];
  debitRial: string[];
  creditRial: string[];
}

const PRESET_COLUMN_MAPS: Record<PresetVendor, PresetColumnMap> = {
  sepidar: {
    voucherNo: ['شماره سند', 'voucher no'],
    date: ['تاریخ سند', 'تاریخ'],
    accountCode: ['کد معین', 'کد حساب'],
    description: ['شرح ردیف', 'شرح آرتیکل', 'شرح'],
    debitRial: ['بدهکار'],
    creditRial: ['بستانکار'],
  },
  rahkaran: {
    voucherNo: ['شماره عطف', 'شماره سند راهکاران', 'شماره سند'],
    date: ['تاریخ سند', 'تاریخ'],
    accountCode: ['معین', 'کد معین'],
    description: ['شرح', 'توضیحات'],
    debitRial: ['مبلغ بدهکار', 'بدهکار'],
    creditRial: ['مبلغ بستانکار', 'بستانکار'],
  },
  mahak: {
    voucherNo: ['شماره سند'],
    date: ['تاریخ'],
    accountCode: ['کد تفصیلی', 'کد تفضیلی', 'کد حساب'],
    description: ['شرح سند', 'شرح'],
    debitRial: ['بدهکار'],
    creditRial: ['بستانکار'],
  },
};

function findColumnIndex(headers: string[], candidates: string[]): number {
  const normalised = headers.map((h) => normaliseKey(h));
  for (const candidate of candidates) {
    const idx = normalised.indexOf(normaliseKey(candidate));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Deterministic fixture parser for Sepidar / Rahkaran / Mahak CSV exports (#266).
 * Kept separate from `SOURCE_PROFILES` until verified against live vendor export files.
 */
export function parsePresetVoucherCsv(
  vendor: PresetVendor,
  csvContent: string,
  maxRows = 10_000,
): ParsedPresetFixture {
  const parsed = parseCsv(csvContent, maxRows);
  const map = PRESET_COLUMN_MAPS[vendor];

  const voucherIdx = findColumnIndex(parsed.headers, map.voucherNo);
  const dateIdx = findColumnIndex(parsed.headers, map.date);
  const accountIdx = findColumnIndex(parsed.headers, map.accountCode);
  const descIdx = findColumnIndex(parsed.headers, map.description);
  const debitIdx = findColumnIndex(parsed.headers, map.debitRial);
  const creditIdx = findColumnIndex(parsed.headers, map.creditRial);

  if (voucherIdx === -1 || dateIdx === -1 || accountIdx === -1 || debitIdx === -1 || creditIdx === -1) {
    throw new Error(`Missing required ${vendor} columns in fixture CSV.`);
  }

  const rows: ParsedPresetVoucherRow[] = parsed.rows.map((row) => ({
    voucherNo: row[voucherIdx] ?? '',
    date: row[dateIdx] ?? '',
    accountCode: row[accountIdx] ?? '',
    description: descIdx === -1 ? '' : (row[descIdx] ?? ''),
    debitRial: row[debitIdx] ?? '0',
    creditRial: row[creditIdx] ?? '0',
  }));

  return { vendor, headers: parsed.headers, rows };
}
