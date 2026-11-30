import * as fs from 'fs';
import * as path from 'path';
import { parsePresetVoucherCsv, PresetVendor } from './iranian-fixture-parsers';

const FIXTURES_DIR = path.resolve(__dirname, '../../__fixtures__/profiles');

describe('Deterministic fixture parsers for Sepidar / Rahkaran / Mahak (#266)', () => {
  it.each<[PresetVendor, string, string, string]>([
    ['sepidar', 'sepidar-voucher.csv', '101', '110101'],
    ['rahkaran', 'rahkaran-voucher.csv', '204', '110201'],
    ['mahak', 'mahak-voucher.csv', '309', '610101'],
  ])(
    'parses %s fixture (%s) deterministically into voucher rows',
    (vendor, fileName, expectedVoucher, expectedAccount) => {
      const csv = fs.readFileSync(path.join(FIXTURES_DIR, fileName), 'utf8');
      const result = parsePresetVoucherCsv(vendor, csv);

      expect(result.vendor).toBe(vendor);
      expect(result.rows).toHaveLength(2);
      expect(result.rows[0].voucherNo).toBe(expectedVoucher);
      expect(result.rows[0].accountCode).toBe(expectedAccount);
      expect(result.rows[0].debitRial).not.toBe('0');
      expect(result.rows[1].creditRial).toBe(result.rows[0].debitRial);
    },
  );

  it('rejects fixtures missing required vendor columns', () => {
    expect(() => parsePresetVoucherCsv('sepidar', 'foo,bar\n1,2\n')).toThrow(
      /Missing required sepidar columns/,
    );
  });
});
