import { resolveFinancePeriod } from './finance-period';

const NOW = new Date('2026-12-01T10:00:00Z');
const DE = { calendar: 'gregorian' as const, timeZone: 'Europe/Berlin' };
const FA = { calendar: 'jalali' as const, timeZone: 'Asia/Tehran' };

describe('resolveFinancePeriod', () => {
  it('gregorian months, quarters and years use civil days of the zone', () => {
    expect(resolveFinancePeriod({ period: 'this_month' }, DE, NOW)).toMatchObject({ from: '2026-12-01', to: '2026-12-31', asOf: '2026-12-01' });
    expect(resolveFinancePeriod({ period: 'last_month' }, DE, NOW)).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveFinancePeriod({ period: 'this_quarter' }, DE, NOW)).toMatchObject({ from: '2026-10-01', to: '2026-12-31' });
    expect(resolveFinancePeriod({ period: 'last_quarter' }, DE, NOW)).toMatchObject({ from: '2026-07-01', to: '2026-09-30' });
    expect(resolveFinancePeriod({ period: 'last_year' }, DE, NOW)).toMatchObject({ from: '2025-01-01', to: '2025-12-31' });
    expect(resolveFinancePeriod({ period: 'today' }, DE, NOW)).toMatchObject({ from: '2026-12-01', to: '2026-12-01' });
  });

  it('weeks start on Monday for the gregorian calendar', () => {
    // 2026-12-01 is a Tuesday.
    expect(resolveFinancePeriod({ period: 'this_week' }, DE, NOW)).toMatchObject({ from: '2026-11-30', to: '2026-12-06' });
    expect(resolveFinancePeriod({ period: 'last_week' }, DE, NOW)).toMatchObject({ from: '2026-11-23', to: '2026-11-29' });
  });

  it('today follows the zone, not UTC', () => {
    const lateUtc = new Date('2026-12-31T23:30:00Z');
    expect(resolveFinancePeriod({ period: 'today' }, DE, lateUtc).from).toBe('2027-01-01');
  });

  it('explicit dates win over the name and are validated', () => {
    expect(resolveFinancePeriod({ period: 'last_year', from: '2026-01-01', to: '2026-02-28' }, DE, NOW)).toMatchObject({ from: '2026-01-01', to: '2026-02-28' });
    expect(() => resolveFinancePeriod({ from: '2026-02-30' }, DE, NOW)).toThrow();
    expect(() => resolveFinancePeriod({ from: '2026-03-01', to: '2026-02-01' }, DE, NOW)).toThrow();
    expect(() => resolveFinancePeriod({ period: 'next_decade' }, DE, NOW)).toThrow();
  });

  it('jalali month covers the first to the last civil day (no off-by-one from the +03:30 offset)', () => {
    // 2026-12-01 = 1405/09/10 (Azar). Azar 1405 = 2026-11-22 .. 2026-12-21.
    expect(resolveFinancePeriod({ period: 'this_month' }, FA, NOW)).toMatchObject({ from: '2026-11-22', to: '2026-12-21', asOf: '2026-12-01' });
    expect(resolveFinancePeriod({ period: 'last_month' }, FA, NOW)).toMatchObject({ from: '2026-10-23', to: '2026-11-21' });
  });

  it('jalali quarter', () => {
    // Azar is month 9 -> quarter 3 (Mehr, Aban, Azar): 1405/07/01 = 2026-09-23 .. 1405/09/30 = 2026-12-21.
    const q = resolveFinancePeriod({ period: 'this_quarter' }, FA, NOW);
    expect(q).toMatchObject({ from: '2026-09-23', to: '2026-12-21' });
    expect(q.label).toContain('1405 Q3');
    expect(resolveFinancePeriod({ period: 'last_quarter' }, FA, NOW).label).toContain('1405 Q2');
  });
});
