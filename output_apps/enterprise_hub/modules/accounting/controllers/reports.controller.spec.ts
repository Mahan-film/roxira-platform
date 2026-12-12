import 'reflect-metadata';
import { ReportsController } from './reports.controller';
import { FinancialReportsService } from '../services/financial-reports.service';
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
});
