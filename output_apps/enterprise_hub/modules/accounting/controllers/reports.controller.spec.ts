import 'reflect-metadata';
import { BadRequestException, StreamableFile, ValidationPipe } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { PartyStatementQueryDto, TrialBalanceQueryDto } from '../dto/report.dto';
import { FinancialReportsService } from '../services/financial-reports.service';
import { ReportExportService } from '../services/report-export.service';
import { AuthenticatedRequest } from '../../auth/guards/jwt-auth.guard';

describe('ReportsController (ageing)', () => {
  it('delegates ageing to FinancialReportsService with verified JWT tenantId and serializes bigint minor units', async () => {
    const ageingMock = jest.fn().mockResolvedValue({
      side: 'receivable',
      asOf: '2026-11-01',
      accountCodes: ['1020'],
      buckets: [{ fromDay: 0, toDay: 30 }, { fromDay: 31, toDay: null }],
      rows: [
        {
          accountCode: '1020',
          accountName: 'حساب‌های دریافتنی',
          partyCode: 'CUS1',
          amounts: [100_050n, 0n],
          open: 100_050n,
          unapplied: 0n,
          balance: 100_050n,
          oldestOpenDay: '2026-10-15',
        },
      ],
      totals: {
        amounts: [100_050n, 0n],
        open: 100_050n,
        unapplied: 0n,
        balance: 100_050n,
      },
    });
    const controller = new ReportsController(
      { ageing: ageingMock } as unknown as FinancialReportsService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const request = { user: { tenantId: '11111111-1111-4111-8111-111111111111' } } as unknown as AuthenticatedRequest;
    const result = (await controller.ageing(request, {
      side: 'receivable',
      to: '2026-11-01',
      edges: [30],
    })) as {
      rows: Array<{ balance: number | string; amounts: Array<number | string> }>;
      totals: { balance: number | string };
    };

    expect(ageingMock).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', {
      side: 'receivable',
      to: '2026-11-01',
      edges: [30],
    });
    expect(result.rows[0].amounts[0]).toBe(1000.5);
    expect(result.rows[0].balance).toBe(1000.5);
    expect(result.totals.balance).toBe(1000.5);
  });

  it('delegates trialBalance, balanceSheet, incomeStatement, cashFlow, partyStatement and export with JWT tenantId', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const request = { user: { tenantId } } as unknown as AuthenticatedRequest;
    const reportsStub = {
      trialBalance: jest.fn().mockResolvedValue({ columns: 8, rows: [{ code: '1010', endingDebit: 123_456n }], totals: { endingDebit: 123_456n } }),
      balanceSheet: jest.fn().mockResolvedValue({ totalAssets: 500_000n, balanced: true }),
      incomeStatement: jest.fn().mockResolvedValue({ netProfit: 250_025n }),
      cashFlow: jest.fn().mockResolvedValue({ closingCash: 900_000n }),
      partyStatement: jest.fn().mockResolvedValue({ partyCode: 'CUS1', ledger: { closing: 49_050n } }),
    } as unknown as FinancialReportsService;
    const file = { body: Buffer.from('PK'), filename: 'trial-balance.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    const exporterStub = {
      export: jest.fn().mockResolvedValue(file),
    } as unknown as ReportExportService;

    const controller = new ReportsController(reportsStub, exporterStub, {} as never, {} as never, {} as never);

    const tb = (await controller.trialBalance(request, { columns: 8 })) as { totals: { endingDebit: number } };
    expect(tb.totals.endingDebit).toBe(1234.56);

    const bs = (await controller.balanceSheet(request, { fiscalYearId: 1 })) as { totalAssets: number };
    expect(bs.totalAssets).toBe(5000);

    const is = (await controller.incomeStatement(request, { fiscalYearId: 1 })) as { netProfit: number };
    expect(is.netProfit).toBe(2500.25);

    const cf = (await controller.cashFlow(request, { fiscalYearId: 1 })) as { closingCash: number };
    expect(cf.closingCash).toBe(9000);

    const ps = (await controller.partyStatement(request, { partyCode: 'CUS1' })) as { ledger: { closing: number } };
    expect(ps.ledger.closing).toBe(490.5);

    const res = { setHeader: jest.fn() };
    const stream = await controller.export(request, 'trial-balance', { columns: 4, format: 'xlsx' }, res);
    expect(exporterStub.export).toHaveBeenCalledWith(tenantId, 'trial-balance', { columns: 4, format: 'xlsx' });
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', file.contentType);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="trial-balance.xlsx"');
    expect(stream).toBeInstanceOf(StreamableFile);
    await expect(controller.export(request, 'unknown-report', {}, res)).rejects.toThrow(BadRequestException);
  });

  it('validates TrialBalanceQueryDto columns (2/4/6/8/10) and PartyStatementQueryDto through ValidationPipe', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true });
    for (const cols of ['2', '4', '6', '8', '10']) {
      const dto = (await pipe.transform({ columns: cols }, { type: 'query', metatype: TrialBalanceQueryDto })) as TrialBalanceQueryDto;
      expect(dto.columns).toBe(Number(cols));
    }
    await expect(pipe.transform({ columns: '3' }, { type: 'query', metatype: TrialBalanceQueryDto })).rejects.toThrow(BadRequestException);

    const partyDto = (await pipe.transform({ partyCode: 'CUS1', side: 'receivable' }, { type: 'query', metatype: PartyStatementQueryDto })) as PartyStatementQueryDto;
    expect(partyDto.partyCode).toBe('CUS1');
  });
});
