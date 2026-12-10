import { strFromU8, unzipSync } from 'fflate';
import { writePdf } from './pdf-writer';
import { cellText, csvSafeText, writeCsv, writeDocx, writeJson, writeMarkdown, writeTextFormat } from './report-formats';
import { ReportTable } from './report-table';
import { writeXlsx } from './xlsx-writer';
import { ReportExportService } from '../services/report-export.service';
import { FinancialReportsService } from '../services/financial-reports.service';

const table: ReportTable = {
  title: 'تراز آزمایشی',
  subtitle: 'دوره ۱۴۰۵',
  columns: [{ title: 'حساب' }, { title: 'مبلغ', money: true }],
  rows: [
    { cells: ['=HYPERLINK("x")', 123456789012345678n] },
    { cells: ['a|b, "q"', -5n] },
    { cells: ['جمع', 100n], bold: true },
  ],
};

describe('report formats', () => {
  it('PDF starts with the %PDF header', async () => {
    const pdf = await writePdf(table);
    expect(pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  });

  it('XLSX is a zip with a worksheet', () => {
    const files = unzipSync(new Uint8Array(writeXlsx(table)));
    expect(Object.keys(files)).toContain('xl/worksheets/sheet1.xml');
  });

  it('DOCX is a zip that contains word/document.xml with RTL and the cells', () => {
    const files = unzipSync(new Uint8Array(writeDocx(table)));
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']));
    const xml = strFromU8(files['word/document.xml']);
    expect(xml).toContain('<w:bidi/>');
    expect(xml).toContain('تراز آزمایشی');
    expect(xml).toContain('1234567890123456.78');
  });

  it('CSV has a UTF-8 BOM, quotes fields and escapes formula triggers', () => {
    const csv = writeCsv(table);
    expect([...csv.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = csv.toString('utf8').slice(1);
    expect(text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(text).toContain('"a|b, ""q""",-0.05');
    expect(csvSafeText('+1 foo')).toBe("'+1 foo");
    expect(csvSafeText('-12.5')).toBe('-12.5');
  });

  it('Markdown is a pipe table with matching column counts', () => {
    const lines = writeMarkdown(table).toString('utf8').split('\n');
    const tableLines = lines.filter((l) => l.startsWith('|'));
    expect(tableLines).toHaveLength(2 + table.rows.length);
    expect(tableLines[1]).toBe('| --- | ---: |');
    expect(tableLines[3]).toContain('a\\|b');
    expect(tableLines[4]).toBe('| **جمع** | **1.00** |');
  });

  it('JSON keeps money as exact decimal strings', () => {
    const parsed = JSON.parse(writeJson(table).toString('utf8'));
    expect(parsed.rows[0].cells[1]).toBe('1234567890123456.78');
    expect(parsed.rows[1].cells[1]).toBe('-0.05');
    expect(cellText(null)).toBe('');
  });

  it('render() dispatches each format with filename and content type', async () => {
    const svc = new ReportExportService({} as FinancialReportsService);
    const csv = await svc.render(table, 'csv', 'r');
    expect(csv).toMatchObject({ filename: 'r.csv', contentType: expect.stringContaining('text/csv') });
    expect((await svc.render(table, 'docx', 'r')).filename).toBe('r.docx');
    expect((await svc.render(table, 'md', 'r')).filename).toBe('r.md');
    expect((await svc.render(table, 'json', 'r')).filename).toBe('r.json');
    expect((await svc.render(table, undefined, 'r')).filename).toBe('r.xlsx');
    expect((await svc.render(table, 'pdf', 'r')).body.subarray(0, 4).toString('latin1')).toBe('%PDF');
    expect(writeTextFormat(table, 'json').length).toBeGreaterThan(0);
  });
});
