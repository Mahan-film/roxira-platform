import { minorToDecimal } from '../../accounting/money';

export interface LegacyCorporateTaxLine {
  accountCode: string | null;
  debit: string;
  credit: string;
  description: string;
}

/**
 * Frozen copy of CorporateTaxService's pre-posting-rules voucher line builder (#364).
 * Never import this into production code; it exists only to prove old-vs-new parity.
 */
export function legacyCorporateTaxLines(
  provision: bigint,
  expenseAccountCode?: string,
  payableAccountCode?: string,
): LegacyCorporateTaxLine[] {
  if (provision <= 0n) {
    return [];
  }
  return [
    {
      accountCode: expenseAccountCode ?? null,
      debit: minorToDecimal(provision),
      credit: '0.00',
      description: 'هزینه مالیات بر درآمد',
    },
    {
      accountCode: payableAccountCode ?? null,
      debit: '0.00',
      credit: minorToDecimal(provision),
      description: 'مالیات بر درآمد پرداختنی',
    },
  ];
}
