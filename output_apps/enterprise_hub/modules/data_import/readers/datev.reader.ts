/**
 * DATEV EXTF/DTVF export (Buchungsstapel, Debitoren/Kreditoren, Kontenbeschriftungen ...).
 *
 * Layout: row 1 is the metadata header ("EXTF";version;category;format name;...), row 2 holds the
 * column captions, the rest are data rows; semicolon separated, double-quote quoted, usually
 * Windows-1252. Decimal commas are rewritten to a dot because the shared number parser treats
 * a comma as a thousands separator (1190,00 would silently become 119000). Everything else stays text:
 * dates stay ddmm or ddmmyyyy, and the S/H flag with Konto and Gegenkonto is NOT turned into
 * balanced journal lines (partial support, see the support matrix). Text only, nothing is executed.
 */

import { parseCsv } from '../parsers/csv.parser';
import { rowLimit } from './limits';
import { FormatReader, ReaderError } from './reader.types';
import { buildTable, TableNotes } from './tabular';
import { packageOf } from './text-formats.reader';

const DECIMAL_COMMA = /^-?[0-9]+,[0-9]+$/;
const MAX_DATEV_BYTES = 64 * 1024 * 1024;
const META_PATTERN = /^"(EXTF|DTVF)";[0-9]+;[0-9]+;"[^"]*";/;

function stripBom(buffer: Buffer): Buffer {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? buffer.subarray(3) : buffer;
}

function metaLine(buffer: Buffer): string {
  const head = stripBom(buffer).subarray(0, 2048).toString('latin1');
  return head.split('\n')[0].trim();
}

function decodeDatev(buffer: Buffer): { text: string; label: string } {
  const body = stripBom(buffer);
  const utf8 = body.toString('utf8');
  if (utf8.indexOf(String.fromCharCode(0xfffd)) === -1) return { text: utf8, label: 'UTF-8' };
  return { text: new TextDecoder('windows-1252').decode(body), label: 'Windows-1252' };
}

/** True when the first line is a DATEV EXTF/DTVF metadata header. */
export function isDatevHeader(buffer: Buffer): boolean {
  return buffer.length >= 20 && META_PATTERN.test(metaLine(buffer));
}

export const datevReader: FormatReader = {
  id: 'datev',
  labelFa: 'DATEV (EXTF)',
  extensions: ['.csv'],
  detect(buffer) {
    if (buffer.length < 20) return 0;
    return isDatevHeader(buffer) ? 0.99 : 0;
  },
  read(buffer) {
    if (buffer.length > MAX_DATEV_BYTES) throw new ReaderError('حجم فایل DATEV بیش از سقف مجاز است.');
    const { text, label } = decodeDatev(buffer);
    const lines = text.split('\n');
    const meta = (lines[0] ?? '').trim().split(';').map((c) => c.replace(/^"|"$/g, ''));
    const rest = lines.slice(1).join('\n');
    if (!rest.trim()) throw new ReaderError('فایل DATEV سطر عنوان ستون‌ها و داده ندارد.');
    const parsed = parseCsv(rest, rowLimit());
    const notes = new TableNotes();
    const name = (meta[3] || 'DATEV').trim();
    const rows = parsed.rows.map((row) => row.map((cell) => (DECIMAL_COMMA.test(cell) ? cell.replace(',', '.') : cell)));
    const table = buildTable(name, [parsed.headers, ...rows], notes);
    return packageOf('datev', [table], notes, [
      'DATEV ' + meta[0] + ' v' + meta[1] + ' (' + name + ', ' + label + '): ممیز اعشاری مبلغ‌ها به نقطه تبدیل شد؛ تاریخ‌ها (ddmm بدون سال) و نشانگر بدهکار/بستانکار S/H به‌صورت متن می‌مانند و ساخت سطرهای تراز خودکار نیست؛ در نگاشت بررسی کنید.',
    ]);
  },
};
