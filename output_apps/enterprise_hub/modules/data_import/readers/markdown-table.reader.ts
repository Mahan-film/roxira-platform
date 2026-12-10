/**
 * Markdown pipe tables (GFM). Every table (header row, a dashes separator row, body rows) becomes
 * one import table; the nearest heading above it names it. Text only, no HTML is interpreted.
 */

import { rowLimit } from './limits';
import { decodeText } from './persian/text-decode';
import { FormatReader, ReaderError } from './reader.types';
import { buildTable, TableNotes, uniqueTableName } from './tabular';
import { headText, packageOf } from './text-formats.reader';

const SEPARATOR_CELL = /^:?-+:?$/;
const MAX_MD_BYTES = 16 * 1024 * 1024;

/** Split one table line on unescaped pipes (a pipe inside backticks stays part of the cell). */
export function splitMarkdownRow(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let code = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (ch === '`') {
      code = !code;
      cell += ch;
    } else if (ch === '|' && !code) {
      cells.push(cell);
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  const trimmed = line.trim();
  const start = trimmed.startsWith('|') ? 1 : 0;
  const end = trimmed.endsWith('|') && !trimmed.endsWith('\\|') ? cells.length - 1 : cells.length;
  return cells.slice(start, Math.max(start, end)).map((c) => c.trim());
}

function isSeparatorRow(line: string): boolean {
  if (!line.includes('-') || !line.includes('|')) return false;
  const cells = splitMarkdownRow(line);
  return cells.length >= 2 && cells.every((c) => SEPARATOR_CELL.test(c));
}

function isTableLine(line: string): boolean {
  return line.includes('|') && line.trim() !== '';
}

export const markdownTableReader: FormatReader = {
  id: 'markdown',
  labelFa: 'جدول Markdown',
  extensions: ['.md', '.markdown', '.txt'],
  detect(buffer) {
    if (buffer.length === 0 || buffer.subarray(0, 4096).includes(0)) return 0;
    const lines = headText(buffer, 32768).split('\n');
    for (let i = 1; i < lines.length; i += 1) {
      if (isTableLine(lines[i - 1]) && isSeparatorRow(lines[i])) {
        if (splitMarkdownRow(lines[i - 1]).length === splitMarkdownRow(lines[i]).length) return 0.96;
      }
    }
    return 0;
  },
  read(buffer) {
    if (buffer.length > MAX_MD_BYTES) throw new ReaderError('حجم فایل Markdown بیش از سقف مجاز است.');
    const decoded = decodeText(buffer);
    const lines = decoded.text.split('\n');
    const notes = new TableNotes();
    const used = new Set<string>();
    const tables: Array<ReturnType<typeof buildTable>> = [];
    let heading = '';
    let rowsSeen = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const headingMatch = /^ ?#+ +(.+?) *#*$/.exec(lines[i].trim());
      if (headingMatch) heading = headingMatch[1];
      if (!(i + 1 < lines.length && isTableLine(lines[i]) && isSeparatorRow(lines[i + 1]))) continue;
      const matrix: string[][] = [splitMarkdownRow(lines[i])];
      let j = i + 2;
      for (; j < lines.length && isTableLine(lines[j]); j += 1) {
        matrix.push(splitMarkdownRow(lines[j]));
        rowsSeen += 1;
        if (rowsSeen > rowLimit() + 50) throw new ReaderError('حداکثر ' + rowLimit() + ' ردیف در هر بسته مجاز است.');
      }
      tables.push(buildTable(uniqueTableName(heading || 'Table ' + (tables.length + 1), used), matrix, notes));
      heading = '';
      i = j - 1;
    }
    if (tables.length === 0) throw new ReaderError('جدول Markdown در این فایل پیدا نشد.');
    return packageOf('markdown', tables, notes, decoded.notes);
  },
};
