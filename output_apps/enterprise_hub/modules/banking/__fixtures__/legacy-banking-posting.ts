import { toMinor } from '../../accounting/money';

export interface LegacyBankingLine {
  accountCode: string;
  debit: bigint;
  credit: bigint;
}

/**
 * Frozen copy of the legacy pre-engine banking & recon voucher line builder (#366).
 * Only for unit parity specs; never import into production code.
 */
export function legacyBankingLines(
  direction: 'in' | 'out',
  bankAccountCode: string,
  counterAccountCode: string,
  amountRial: number | string,
): LegacyBankingLine[] {
  const minor = toMinor(amountRial);
  if (direction === 'in') {
    return [
      { accountCode: bankAccountCode, debit: minor, credit: 0n },
      { accountCode: counterAccountCode, debit: 0n, credit: minor },
    ];
  }
  return [
    { accountCode: counterAccountCode, debit: minor, credit: 0n },
    { accountCode: bankAccountCode, debit: 0n, credit: minor },
  ];
}
