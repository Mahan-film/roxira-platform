/**
 * DOCX tables (Word): every table in word/document.xml becomes one import table.
 *
 * Read as text only: the ZIP is opened with the shared bounded reader and the XML goes through the
 * safe parser (no DTD, no entities, bounded depth). Macros, embedded objects and images are never
 * touched. Merged cells: a horizontal span adds empty cells, a vertical continuation stays empty.
 */

import { PACKAGE_MAX_UNCOMPRESSED_BYTES } from '../constants/package-import.constants';
import { extractZipEntry, InflateBudget, listZipEntries, ZipReadError } from '../parsers/zip-reader';
import { READER_LIMITS, rowLimit } from './limits';
import { FormatReader, ReaderError } from './reader.types';
import { buildTable, TableNotes, uniqueTableName } from './tabular';
import { packageOf } from './text-formats.reader';
import { childrenNamed, parseXml, XmlNode } from './xml-lite';

const BAD = 'فایل DOCX معتبر نیست یا آسیب‌دیده است.';
const DOCUMENT_PART = 'word/document.xml';

function zipNames(buffer: Buffer): string[] | null {
  if (buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return null;
  try {
    return listZipEntries(buffer).map((e) => e.name);
  } catch {
    return null;
  }
}

/** Text of one paragraph-like node: w:t runs, tabs and line breaks (nested tables are skipped). */
function collectText(node: XmlNode, out: string[]): void {
  for (const child of node.children) {
    if (child.name === 't') out.push(child.text);
    else if (child.name === 'tab') out.push('\t');
    else if (child.name === 'br' || child.name === 'cr') out.push('\n');
    else if (child.name === 'tbl' || child.name === 'drawing' || child.name === 'pict') continue;
    else collectText(child, out);
  }
}

function cellText(tc: XmlNode): string {
  return childrenNamed(tc, 'p')
    .map((p) => {
      const parts: string[] = [];
      collectText(p, parts);
      return parts.join('');
    })
    .join('\n');
}

function spanOf(props: XmlNode | undefined): number {
  const raw = props ? childrenNamed(props, 'gridSpan')[0]?.attrs.val : undefined;
  return Math.min(64, Math.max(1, Number(raw ?? '1') || 1));
}

function isMergeContinuation(props: XmlNode | undefined): boolean {
  const merge = props ? childrenNamed(props, 'vMerge')[0] : undefined;
  return merge !== undefined && (merge.attrs.val ?? 'continue') === 'continue';
}

function tableMatrix(tbl: XmlNode): string[][] {
  const matrix: string[][] = [];
  for (const tr of childrenNamed(tbl, 'tr')) {
    const row: string[] = [];
    for (const tc of childrenNamed(tr, 'tc')) {
      const props = childrenNamed(tc, 'tcPr')[0];
      row.push(isMergeContinuation(props) ? '' : cellText(tc));
      for (let i = 1; i < spanOf(props); i += 1) row.push('');
      if (row.length > READER_LIMITS.maxColumns) break;
    }
    matrix.push(row);
    if (matrix.length > rowLimit() + 50) throw new ReaderError('حداکثر ' + rowLimit() + ' ردیف در هر بسته مجاز است.');
  }
  return matrix;
}

function findTables(node: XmlNode, out: XmlNode[]): void {
  for (const child of node.children) {
    if (child.name === 'tbl') out.push(child);
    else if (child.name === 'sdt' || child.name === 'sdtContent') findTables(child, out);
    if (out.length > READER_LIMITS.maxTables) throw new ReaderError('تعداد جدول‌های فایل بیش از سقف مجاز است.');
  }
}

export const docxReader: FormatReader = {
  id: 'docx',
  labelFa: 'Word (DOCX)',
  extensions: ['.docx'],
  detect(buffer) {
    const names = zipNames(buffer);
    return names && names.includes(DOCUMENT_PART) ? 0.95 : 0;
  },
  read(buffer) {
    let xml: string;
    try {
      const entry = listZipEntries(buffer).find((e) => e.name === DOCUMENT_PART);
      if (!entry) throw new ReaderError(BAD);
      const budget: InflateBudget = { remaining: PACKAGE_MAX_UNCOMPRESSED_BYTES };
      xml = extractZipEntry(buffer, entry, budget).toString('utf8');
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      if (error instanceof ZipReadError && error.code === 'too_large') {
        throw new ReaderError('حجم بازِ فایل DOCX بیش از سقف مجاز است.');
      }
      throw new ReaderError(BAD);
    }
    const root = parseXml(xml);
    const body = root.name === 'document' ? childrenNamed(root, 'body')[0] : undefined;
    if (!body) throw new ReaderError(BAD);
    const found: XmlNode[] = [];
    findTables(body, found);
    if (found.length === 0) {
      throw new ReaderError('هیچ جدولی در این فایل Word پیدا نشد؛ داده‌ها را در یک جدول Word یا در اکسل بفرستید.');
    }
    const notes = new TableNotes();
    const used = new Set<string>();
    const tables = found.map((tbl, i) =>
      buildTable(uniqueTableName('Table ' + (i + 1), used), tableMatrix(tbl), notes, { autoHeader: true }),
    );
    return packageOf('docx', tables, notes, [
      ...(found.length > 1 ? [found.length + ' جدول خوانده شد؛ هر جدول Word یک جدول ورود است.'] : []),
      'جدول‌های تودرتو و متن بیرون از جدول خوانده نمی‌شوند.',
    ]);
  },
};
