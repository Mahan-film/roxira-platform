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

describe('S11 minor-unit exact exports and formula neutralisation', () => {
  const period = { fiscalYearId: 1, from: '2026-03-21', to: '2027-03-20' };
  const exactMinor = 900719925474099312n; // > Number.MAX_SAFE_INTEGER
  const exactDecimal = '9007199254740993.12';
  const emptyTotals = {
    openingDebit: exactMinor,
    openingCredit: 0n,
    priorDebit: 0n,
    priorCredit: 0n,
    periodDebit: 123456n,
    periodCredit: 0n,
    turnoverDebit: exactMinor,
    turnoverCredit: 0n,
    endingDebit: exactMinor,
    endingCredit: 0n,
  };

  const makeMockReports = () =>
    ({
      trialBalance: jest.fn().mockImplementation(async (_t: string, q: { columns?: 2 | 4 | 6 | 8 | 10 }) => {
        const cols = q.columns ?? 4;
        const groups =
          cols === 2
            ? ['ending']
            : cols === 4
              ? ['turnover', 'ending']
              : cols === 6
                ? ['opening', 'period', 'ending']
                : ['opening', 'prior', 'period', 'ending'];
        return {
          period,
          columns: cols,
          groups,
          rows: [{ code: '1010', name: '=CMD()', ...emptyTotals }],
          totals: emptyTotals,
          balanced: true,
        };
      }),
      balanceSheet: jest.fn().mockResolvedValue({
        period,
        currentAssets: { title: 'دارایی‌های جاری', lines: [{ line: 'CASH', title: '@CASH', amount: exactMinor }], total: exactMinor },
        nonCurrentAssets: { title: 'دارایی‌های غیرجاری', lines: [], total: 0n },
        totalAssets: exactMinor,
        currentLiabilities: { title: 'بدهی‌های جاری', lines: [], total: 0n },
        nonCurrentLiabilities: { title: 'بدهی‌های غیرجاری', lines: [], total: 0n },
        totalLiabilities: 0n,
        equity: { title: 'حقوق مالکانه', lines: [{ line: 'CAPITAL', title: '+CAP', amount: exactMinor }], total: exactMinor },
        totalLiabilitiesAndEquity: exactMinor,
        balanced: true,
        difference: 0n,
        inferredAccounts: [],
      }),
      incomeStatement: jest.fn().mockResolvedValue({
        period,
        revenue: { title: 'درآمدها', lines: [{ line: 'REVENUE', title: '-REV', amount: exactMinor }], total: exactMinor },
        costOfSales: { title: 'بهای تمام‌شده', lines: [], total: 0n },
        grossProfit: exactMinor,
        operatingExpenses: { title: 'هزینه‌ها', lines: [], total: 0n },
        otherOperatingIncome: { title: 'سایر درآمدها', lines: [], total: 0n },
        operatingProfit: exactMinor,
        financeCosts: { title: 'هزینه‌های مالی', lines: [], total: 0n },
        nonOperating: { title: 'غیرعملیاتی', lines: [], total: 0n },
        profitBeforeTax: exactMinor,
        incomeTax: { title: 'مالیات بر درآمد', lines: [], total: 0n },
        netProfit: exactMinor,
        inferredAccounts: [],
      }),
      cashFlow: jest.fn().mockResolvedValue({
        period,
        netProfit: exactMinor,
        operating: { title: 'جریان عملیاتی', lines: [{ line: 'OP', title: '=OP', amount: exactMinor }], total: exactMinor },
        operatingCash: exactMinor,
        investing: { title: 'جریان سرمایه‌گذاری', lines: [], total: 0n },
        financing: { title: 'جریان تأمین مالی', lines: [], total: 0n },
        netChange: exactMinor,
        openingCash: 0n,
        closingCash: exactMinor,
        reconciled: true,
        difference: 0n,
      }),
      partyStatement: jest.fn().mockResolvedValue({
        partyCode: 'CUS1',
        side: 'receivable',
        accountCodes: ['1020'],
        ledger: {
          accountCode: '1020',
          accountName: 'حساب‌های دریافتنی',
          partyCode: 'CUS1',
          period,
          opening: 0n,
          totalDebit: exactMinor,
          totalCredit: 0n,
          closing: exactMinor,
          lines: [
            {
              entryId: 1,
              entryNumber: 'J-1',
              accountCode: '1020',
              date: '2026-04-01',
              description: '=EVIL_DESC',
              debit: exactMinor,
              credit: 0n,
              running: exactMinor,
            },
          ],
          truncated: false,
        },
        ageing: {
          asOf: '2027-03-20',
          side: 'receivable',
          buckets: ['0-30'],
          rows: [{ partyCode: 'CUS1', amounts: [exactMinor], balance: exactMinor, unapplied: 0n }],
          totals: [exactMinor],
          grandTotal: exactMinor,
          unallocated: 0n,
        },
      }),
    }) as unknown as FinancialReportsService;

  it.each([2, 4, 6, 8] as const)(
    'exports %i-column trial balance with exact minor-unit decimals and formula neutralisation',
    async (columns) => {
      const svc = new ReportExportService(makeMockReports());
      const xlsx = await svc.export('t1', 'trial-balance', { ...period, columns, format: 'xlsx' });
      const xml = strFromU8(unzipSync(new Uint8Array(xlsx.body))['xl/worksheets/sheet1.xml']);
      expect(xml).toContain(`<v>${exactDecimal}</v>`);
      expect(xml).toMatch(/('|\&apos;|&#39;)=CMD\(\)/);

      const csv = await svc.export('t1', 'trial-balance', { ...period, columns, format: 'csv' });
      const csvText = csv.body.toString('utf8');
      expect(csvText).toContain(exactDecimal);
      expect(csvText).toContain("'=CMD()");
    },
  );

  it.each([
    ['balance-sheet', {}, '@CASH'],
    ['income-statement', {}, '-REV'],
    ['cash-flow', {}, '=OP'],
    ['party-statement', { partyCode: 'CUS1' }, '=EVIL_DESC'],
  ] as const)(
    'exports %s with exact minor-unit decimals and neutralises %s',
    async (report, extra, formulaCell) => {
      const svc = new ReportExportService(makeMockReports());
      const xlsx = await svc.export('t1', report, { ...period, ...extra, format: 'xlsx' });
      const xml = strFromU8(unzipSync(new Uint8Array(xlsx.body))['xl/worksheets/sheet1.xml']);
      expect(xml).toContain(`<v>${exactDecimal}</v>`);
      expect(xml).toContain(`'${formulaCell}`);

      const csv = await svc.export('t1', report, { ...period, ...extra, format: 'csv' });
      const csvText = csv.body.toString('utf8');
      expect(csvText).toContain(exactDecimal);
      expect(csvText).toContain(`'${formulaCell}`);
    },
  );
});
