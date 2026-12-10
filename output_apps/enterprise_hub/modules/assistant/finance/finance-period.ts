import { BadRequestException } from '@nestjs/common';
import { ASSISTANT_TZ_OFFSET_MS } from '../constants/assistant.constants';
import { jalaliToday, resolvePeriod, tehranMidnight } from '../services/jalali-period';
import { FinanceContext } from './finance-context';

/** Named periods the finance tools accept. Calendar months and quarters follow the calendar of the pack. */
export const FINANCE_PERIODS = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'this_year',
  'last_year',
] as const;
export type FinancePeriodName = (typeof FINANCE_PERIODS)[number];

/** A resolved period: inclusive civil days (YYYY-MM-DD) in the time zone of the pack. */
export interface FinancePeriod {
  from: string;
  to: string;
  /** Human readable, language neutral label. */
  label: string;
  /** The civil day the data is read at (today in the time zone of the pack). */
  asOf: string;
}

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const isoToMs = (iso: string): number => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};
const msToIso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Today as a civil day in the given IANA zone. */
export function civilToday(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** A real calendar day in ISO form, or a 400. */
export function requireIsoDay(value: string, field: string): string {
  if (!ISO_DAY.test(value) || msToIso(isoToMs(value)) !== value) {
    throw new BadRequestException(`${field} must be a real date in the form YYYY-MM-DD.`);
  }
  return value;
}

/** Tehran midnight instant -> its civil day (the zone is fixed: the Jalali calendar is only used there). */
const tehranDay = (instant: Date): string => msToIso(instant.getTime() + ASSISTANT_TZ_OFFSET_MS);

function gregorianPeriod(name: FinancePeriodName, today: string): { from: string; to: string } {
  const t = isoToMs(today);
  const y = new Date(t).getUTCFullYear();
  const m = new Date(t).getUTCMonth(); // 0-based
  const weekday = (new Date(t).getUTCDay() + 6) % 7; // Monday = 0
  const monthRange = (year: number, month: number) => ({
    from: msToIso(Date.UTC(year, month, 1)),
    to: msToIso(Date.UTC(year, month + 1, 0)),
  });
  const quarterStart = Math.floor(m / 3) * 3;
  switch (name) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday':
      return { from: msToIso(t - DAY_MS), to: msToIso(t - DAY_MS) };
    case 'this_week':
      return { from: msToIso(t - weekday * DAY_MS), to: msToIso(t - weekday * DAY_MS + 6 * DAY_MS) };
    case 'last_week':
      return { from: msToIso(t - (weekday + 7) * DAY_MS), to: msToIso(t - (weekday + 1) * DAY_MS) };
    case 'this_month':
      return monthRange(y, m);
    case 'last_month':
      return monthRange(y, m - 1);
    case 'this_quarter':
      return { from: msToIso(Date.UTC(y, quarterStart, 1)), to: msToIso(Date.UTC(y, quarterStart + 3, 0)) };
    case 'last_quarter':
      return { from: msToIso(Date.UTC(y, quarterStart - 3, 1)), to: msToIso(Date.UTC(y, quarterStart, 0)) };
    case 'this_year':
      return { from: `${y}-01-01`, to: `${y}-12-31` };
    case 'last_year':
      return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  }
}

function jalaliPeriod(name: FinancePeriodName, now: Date): { from: string; to: string; label: string } {
  if (name === 'this_quarter' || name === 'last_quarter') {
    const { jy, jm } = jalaliToday(now);
    let year = jy;
    let quarter = Math.ceil(jm / 3) + (name === 'last_quarter' ? -1 : 0);
    if (quarter < 1) {
      quarter = 4;
      year -= 1;
    }
    const startMonth = (quarter - 1) * 3 + 1;
    const from = tehranMidnight(year, startMonth, 1);
    const next = quarter === 4 ? tehranMidnight(year + 1, 1, 1) : tehranMidnight(year, startMonth + 3, 1);
    return { from: tehranDay(from), to: tehranDay(new Date(next.getTime() - 1)), label: `${year} Q${quarter}` };
  }
  const range = resolvePeriod({ period: name }, now);
  return {
    from: tehranDay(range.from as Date),
    to: tehranDay(new Date((range.to as Date).getTime() - 1)),
    label: range.label,
  };
}

/**
 * Resolves a named period or an explicit range to inclusive civil days. Explicit dates win over the
 * name. The calendar and the time zone come from the pack in `ctx`, never from the model.
 */
export function resolveFinancePeriod(
  input: { period?: string; from?: string; to?: string },
  ctx: Pick<FinanceContext, 'calendar' | 'timeZone'>,
  now: Date = new Date(),
  defaultPeriod: FinancePeriodName = 'this_month',
): FinancePeriod {
  const asOf = civilToday(now, ctx.timeZone);
  if (input.from || input.to) {
    if (ctx.calendar === 'jalali') {
      const range = resolvePeriod({ from: input.from, to: input.to }, now);
      const from = range.from ? tehranDay(range.from) : '1970-01-01';
      const to = range.to ? tehranDay(new Date(range.to.getTime() - 1)) : asOf;
      return { from, to, label: `${from}..${to}`, asOf };
    }
    const from = input.from ? requireIsoDay(input.from, 'from') : '1970-01-01';
    const to = input.to ? requireIsoDay(input.to, 'to') : asOf;
    if (from > to) {
      throw new BadRequestException('from must not be after to.');
    }
    return { from, to, label: `${from}..${to}`, asOf };
  }
  const name = (input.period ?? defaultPeriod) as FinancePeriodName;
  if (!(FINANCE_PERIODS as readonly string[]).includes(name)) {
    throw new BadRequestException(`Unknown period: ${String(input.period)}`);
  }
  if (ctx.calendar === 'jalali') {
    const range = jalaliPeriod(name, now);
    return { ...range, label: `${range.label} (${range.from}..${range.to})`, asOf };
  }
  const range = gregorianPeriod(name, asOf);
  return { ...range, label: `${range.from}..${range.to}`, asOf };
}
