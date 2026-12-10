import { BadRequestException, Injectable, StreamableFile } from '@nestjs/common';
import { ExportableReport, ExportReportQueryDto, ReportFormat } from '../dto/report.dto';
import { Book, bookPages, bookSheet, generalLedgerBook, journalBook } from '../reports/legal-books';
import { rowsPerPage, writePdf, writePdfs } from '../reports/pdf-writer';
import { TEXT_FORMAT_META, TextReportFormat, writeTextFormat } from '../reports/report-formats';
import { ReportTable } from '../reports/report-table';
import {
  ageingTable,
  partyStatementTable,
  balanceSheetTable,
  cashFlowTable,
  chartOfAccountsTable,
  equityChangesTable,
  incomeStatementTable,
  jalali,
  ledgerTable,
  periodText,
  trialBalanceTable,
} from '../reports/report-tables';
import { writeXlsx } from '../reports/xlsx-writer';
import { FinancialReportsService } from './financial-reports.service';

export interface ExportedReport {
  body: Buffer;
  filename: string;
  contentType: string;
}

/** Builds one report and renders it as XLSX, PDF, CSV, Markdown, JSON or DOCX. */
@Injectable()
export class ReportExportService {
  constructor(private readonly reports: FinancialReportsService) {}

  /** The legal books (#249) are paged here, so each page carries its totals; null for other reports. */
  private async book(tenantId: string, report: ExportableReport, query: ExportReportQueryDto): Promise<Book | null> {
    const period = { fiscalYearId: query.fiscalYearId, from: query.from, to: query.to };
    if (report === 'journal-book') {
      const data = await this.reports.journalBook(tenantId, period);
      return journalBook(data.lines, periodText(data.period), jalali);
    }
    if (report === 'general-ledger-book') {
      const data = await this.reports.generalLedgerBook(tenantId, { ...period, level: query.level });
      return generalLedgerBook(data.accounts, periodText(data.period), jalali);
    }
    return null;
  }

  private async table(
    tenantId: string,
    report: ExportableReport,
    query: ExportReportQueryDto,
  ): Promise<ReportTable> {
    const { format: _format, ...filters } = query;
    const period = { fiscalYearId: query.fiscalYearId, from: query.from, to: query.to };
    switch (report) {
      case 'trial-balance': {
        const data = await this.reports.trialBalance(tenantId, filters);
        return trialBalanceTable(data, `تراز آزمایشی ${data.columns} ستونی`);
      }
      case 'subsidiary': {
        const data = await this.reports.subsidiary(tenantId, filters);
        return trialBalanceTable(data, `تراز تفصیلی ${data.columns} ستونی`);
      }
      case 'ledger':
        if (!query.accountCode) {
          throw new BadRequestException('کد حساب برای خروجی دفتر لازم است.');
        }
        return ledgerTable(
          await this.reports.accountLedger(tenantId, {
            ...period,
            accountCode: query.accountCode,
            partyCode: query.partyCode,
            limit: 5000,
          }),
        );
      case 'balance-sheet':
        return balanceSheetTable(await this.reports.balanceSheet(tenantId, period));
      case 'income-statement':
        return incomeStatementTable(await this.reports.incomeStatement(tenantId, period));
      case 'cash-flow':
        return cashFlowTable(await this.reports.cashFlow(tenantId, period));
      case 'equity-changes':
        return equityChangesTable(await this.reports.equityChanges(tenantId, period));
      case 'chart-of-accounts':
        return chartOfAccountsTable(await this.reports.chartOfAccounts(tenantId));
      case 'journal-book':
      case 'general-ledger-book':
        throw new Error(`${report} is a book; export() pages it`);
      case 'party-statement':
        if (!query.partyCode) {
          throw new BadRequestException('کد تفصیلی (مشتری یا تأمین‌کننده) برای صورت‌حساب لازم است.');
        }
        return partyStatementTable(
          await this.reports.partyStatement(tenantId, {
            ...period,
            partyCode: query.partyCode,
            side: query.side,
            accountCode: query.accountCode,
            edges: query.edges,
          }),
        );
      case 'ageing':
        return ageingTable(
          await this.reports.ageing(tenantId, {
            side: query.side,
            to: query.to,
            accountCode: query.accountCode,
            partyCode: query.partyCode,
            edges: query.edges,
          }),
        );
    }
  }

  async export(
    tenantId: string,
    report: ExportableReport,
    query: ExportReportQueryDto,
  ): Promise<ExportedReport> {
    const book = await this.book(tenantId, report, query);
    if (book && query.format === 'pdf') {
      const pages = bookPages(book, rowsPerPage(book.columns.length + (book.withBalance ? 3 : 2)));
      return { body: await writePdfs(pages), filename: `${report}.pdf`, contentType: 'application/pdf' };
    }
    return this.render(book ? bookSheet(book) : await this.table(tenantId, report, query), query.format, report);
  }

  /** Renders a ready table (a report core's output) as XLSX, PDF, CSV, Markdown, JSON or DOCX; the one path every report file takes. */
  async render(table: ReportTable, format: ReportFormat | undefined, name: string): Promise<ExportedReport> {
    if (format === 'pdf') {
      return { body: await writePdf(table), filename: `${name}.pdf`, contentType: 'application/pdf' };
    }
    if (format && format !== 'xlsx') {
      const meta = TEXT_FORMAT_META[format as TextReportFormat];
      return {
        body: writeTextFormat(table, format as TextReportFormat),
        filename: `${name}.${meta.ext}`,
        contentType: meta.contentType,
      };
    }
    return {
      body: writeXlsx(table),
      filename: `${name}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  /** Sets the download headers on the response and wraps the bytes for Nest. */
  download(file: ExportedReport, response: { setHeader(name: string, value: string): void }): StreamableFile {
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return new StreamableFile(file.body);
  }
}
