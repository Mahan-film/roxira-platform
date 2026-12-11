import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { CalendarService, convert, parseDate } from '../../calendar';
import { CloseChecklistDto, CloseChecklistItemDto } from '../dto/fiscal-year.dto';
import { FiscalYearEntity } from '../entities/fiscal-year.entity';
import { FiscalCloseChecklistRepository } from '../repositories/fiscal-close-checklist.repository';
import { FiscalYearRepository } from '../repositories/fiscal-year.repository';

/**
 * Pre-close checklist of a fiscal year. Read-only: it counts what would be wrong at close time.
 *
 * Blocking items (a close is refused with 409 while any is not ok) are the two ledger invariants:
 * unposted draft/temporary vouchers and unbalanced posted entries. The rest are advisory: bank
 * lines, cheques and invoices can legitimately stay open over a year end, and the period lock is
 * set by the close itself.
 */
@Injectable()
export class FiscalCloseChecklistService {
  constructor(
    private readonly repository: FiscalCloseChecklistRepository,
    private readonly fiscalYears: FiscalYearRepository,
    private readonly calendar: CalendarService,
  ) {}

  async forYear(tenantId: string, id: number, manager?: EntityManager): Promise<CloseChecklistDto> {
    const year = await this.fiscalYears.find(tenantId, id, manager);
    if (!year) {
      throw new NotFoundException(`سال مالی با شناسه ${id} یافت نشد.`);
    }
    return this.build(tenantId, year, manager);
  }

  /** Throws 409 naming the failing codes while a blocking item is not ok. */
  async assertCloseable(tenantId: string, year: FiscalYearEntity, manager: EntityManager): Promise<void> {
    const checklist = await this.build(tenantId, year, manager);
    const failing = checklist.items.filter((item) => item.blocking && !item.ok).map((item) => item.code);
    if (failing.length > 0) {
      throw new ConflictException({
        statusCode: 409,
        message: `سال مالی ${year.name} را نمی‌توان بست؛ موارد ناتمام: ${failing.join(', ')}`,
        failingCodes: failing,
      });
    }
  }

  private lastJalaliMonth(day: string): { year: number; month: number } | null {
    try {
      const j = convert(parseDate('gregorian', day), 'jalali');
      return { year: j.year, month: j.month };
    } catch {
      return null;
    }
  }

  private periodsOf(year: FiscalYearEntity): Array<{ start: string; end: string }> {
    try {
      const jStart = convert(parseDate('gregorian', year.startDate), 'jalali');
      return this.calendar
        .fiscalMonths(this.calendar.iranFiscalYear, jStart.year)
        .map((p) => ({ start: p.startDate, end: p.endDate }));
    } catch {
      return [{ start: year.startDate, end: year.endDate }];
    }
  }

  private async build(
    tenantId: string,
    year: FiscalYearEntity,
    manager?: EntityManager,
  ): Promise<CloseChecklistDto> {
    const counts = await this.repository.counts(
      tenantId,
      year,
      this.lastJalaliMonth(year.endDate),
      manager,
    );
    const locks = await this.repository.activeLocks(tenantId, manager);
    const periods = this.periodsOf(year);
    const unlocked = periods.filter(
      (p) => !locks.some((l) => l.periodStart <= p.start && l.periodEnd >= p.end),
    ).length;

    const item = (
      code: string,
      blocking: boolean,
      count: number,
      detail: string,
    ): CloseChecklistItemDto => ({ code, ok: count === 0, count, blocking, detail });

    const items: CloseChecklistItemDto[] = [
      item('DRAFT_VOUCHERS', true, counts.draftVouchers, 'Draft or temporary vouchers dated in the year'),
      item('UNBALANCED_ENTRIES', true, counts.unbalancedEntries, 'Posted entries whose debit and credit differ'),
      item('UNMATCHED_BANK_LINES', false, counts.unmatchedBankLines, 'Bank statement lines not matched to a voucher'),
      item('UNDEPRECIATED_ASSETS', false, counts.undepreciatedAssets, 'Active fixed assets without depreciation for the last month'),
      item(
        'OPEN_INVOICES',
        false,
        counts.draftSalesInvoices + counts.draftPurchaseInvoices,
        `Draft invoices: ${counts.draftSalesInvoices} sales, ${counts.draftPurchaseInvoices} purchase`,
      ),
      item('UNRECONCILED_CHEQUES', false, counts.unreconciledCheques, 'Cheques due in the year that are not cleared, spent or returned'),
      item('PERIODS_UNLOCKED', false, unlocked, 'Periods of the year not yet locked (the close locks the year)'),
    ];
    return {
      fiscalYearId: year.id,
      closeable: items.every((i) => !i.blocking || i.ok),
      items,
    };
  }
}
