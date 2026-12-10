import { strToU8, zipSync } from 'fflate';
import { minorToDecimal } from '../money';
import { ReportCell, ReportTable } from './report-table';

/** Text-based report formats; xlsx and pdf live in their own writers. */
export type TextReportFormat = 'csv' | 'md' | 'json' | 'docx';

/** Neutralise spreadsheet formula triggers (= + - @ TAB CR) in text cells; plain numbers stay as they are. */
export function csvSafeText(text: string): string {
  const plainNumber = /^-?\d+(\.\d+)?$/.test(text);
  return !plainNumber && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** Exact text of a cell: money is the exact decimal string of the minor units, never a float. */
export function cellText(cell: ReportCell): string {
  if (cell === null) return '';
  return typeof cell === 'bigint' ? minorToDecimal(cell) : cell;
}

const csvField = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** UTF-8 CSV with a BOM (so Excel reads Persian text) and CRLF line ends. */
export function writeCsv(table: ReportTable): Buffer {
  const line = (cells: ReportCell[]) =>
    cells.map((cell) => csvField(typeof cell === 'bigint' ? cellText(cell) : csvSafeText(cellText(cell)))).join(',');
  const lines = [
    line([table.title]),
    line([table.subtitle]),
    line(table.columns.map((column) => column.title)),
    ...table.rows.map((row) => line(row.cells)),
  ];
  return Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');
}

const mdEscape = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/</g, '&lt;');

/** GitHub-flavoured Markdown: heading, subtitle, then a pipe table (money columns right-aligned). */
export function writeMarkdown(table: ReportTable): Buffer {
  const header = `| ${table.columns.map((column) => mdEscape(column.title)).join(' | ')} |`;
  const separator = `| ${table.columns.map((column) => (column.money ? '---:' : '---')).join(' | ')} |`;
  const body = table.rows.map((row) => {
    const cells = table.columns.map((_, index) => {
      const text = mdEscape(cellText(row.cells[index] ?? null));
      return row.bold && text ? `**${text}**` : text;
    });
    return `| ${cells.join(' | ')} |`;
  });
  const out = [`# ${mdEscape(table.title)}`, '', mdEscape(table.subtitle), '', header, separator, ...body, ''];
  return Buffer.from(out.join('\n'), 'utf8');
}

/** JSON with money as exact decimal strings. */
export function writeJson(table: ReportTable): Buffer {
  const payload = {
    title: table.title,
    subtitle: table.subtitle,
    columns: table.columns.map((column) => ({ title: column.title, money: column.money === true })),
    rows: table.rows.map((row) => ({ bold: row.bold === true, cells: row.cells.map((cell) => (cell === null ? null : cellText(cell))) })),
  };
  return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

const escapeXml = (text: string): string =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function paragraph(text: string, options: { bold?: boolean; size?: number; left?: boolean } = {}): string {
  const props = `<w:rPr>${options.bold ? '<w:b/><w:bCs/>' : ''}<w:rFonts w:ascii="Tahoma" w:hAnsi="Tahoma" w:cs="Tahoma"/><w:rtl/>${
    options.size ? `<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>` : ''
  }</w:rPr>`;
  const jc = options.left ? '<w:jc w:val="left"/>' : '';
  return `<w:p><w:pPr><w:bidi/>${jc}</w:pPr><w:r>${props}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

/** A right-to-left .docx: title, subtitle and one table, as minimal OOXML zipped with fflate. */
export function writeDocx(table: ReportTable): Buffer {
  const cell = (text: string, bold: boolean, money: boolean) =>
    `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${paragraph(text, { bold, left: money })}</w:tc>`;
  const rows = [
    `<w:tr><w:trPr><w:tblHeader/></w:trPr>${table.columns.map((column) => cell(column.title, true, false)).join('')}</w:tr>`,
    ...table.rows.map(
      (row) =>
        `<w:tr>${table.columns
          .map((column, index) => cell(cellText(row.cells[index] ?? null), row.bold === true, column.money === true))
          .join('')}</w:tr>`,
    ),
  ];
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`)
    .join('');
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${W_NS}"><w:body>` +
    paragraph(table.title, { bold: true, size: 32 }) +
    paragraph(table.subtitle) +
    `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:bidiVisual/><w:tblBorders>${borders}</w:tblBorders></w:tblPr>` +
    `<w:tblGrid>${table.columns.map(() => '<w:gridCol/>').join('')}</w:tblGrid>${rows.join('')}</w:tbl>` +
    `<w:p/><w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:bidi/></w:sectPr></w:body></w:document>`;
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(contentTypes),
      '_rels/.rels': strToU8(rels),
      'word/document.xml': strToU8(documentXml),
    }),
  );
}

export const TEXT_FORMAT_META: Record<TextReportFormat, { ext: string; contentType: string }> = {
  csv: { ext: 'csv', contentType: 'text/csv; charset=utf-8' },
  md: { ext: 'md', contentType: 'text/markdown; charset=utf-8' },
  json: { ext: 'json', contentType: 'application/json; charset=utf-8' },
  docx: { ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
};

export function writeTextFormat(table: ReportTable, format: TextReportFormat): Buffer {
  switch (format) {
    case 'csv':
      return writeCsv(table);
    case 'md':
      return writeMarkdown(table);
    case 'json':
      return writeJson(table);
    case 'docx':
      return writeDocx(table);
  }
}
