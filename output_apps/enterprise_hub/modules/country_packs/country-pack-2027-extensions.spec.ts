import {
  computeHgb256aUnrealizedLossMinor,
  DE_PACK_EXTENSION_2027,
  isTenPointChecklistComplete,
  MY_PACK_EXTENSION_2027,
  validateEn16931PreFlight,
} from './country-pack-2027-extensions';

describe('2027 CountryPackExtensions (DE HGB §256a / EN 16931 & MY MyInvois)', () => {
  it('satisfies all 10 readiness checklist points for DE and MY packs', () => {
    expect(isTenPointChecklistComplete(DE_PACK_EXTENSION_2027)).toBe(true);
    expect(isTenPointChecklistComplete(MY_PACK_EXTENSION_2027)).toBe(true);
    expect(DE_PACK_EXTENSION_2027.fxValuation.recognizeUnrealizedGains).toBe(false);
    expect(DE_PACK_EXTENSION_2027.fxValuation.dayOneAutoReversal).toBe(true);
    expect(DE_PACK_EXTENSION_2027.costCenters.primaryHook).toBe('KOST1');
    expect(DE_PACK_EXTENSION_2027.costCenters.secondaryHook).toBe('KOST2');
    expect(DE_PACK_EXTENSION_2027.archivePolicy.retentionYears).toBe(10);
    expect(MY_PACK_EXTENSION_2027.eInvoicing.cancelWindowHours).toBe(72);
    expect(MY_PACK_EXTENSION_2027.eInvoicing.paymentRails).toContain('DUITNOW_QR');
  });

  it('computes HGB §256a unrealized loss with day-one reversal and 0n unrealized gain in bigint', () => {
    // Carrying 1000.00 EUR (100000 cents) at rate 1.000000 (1_000_000 micros),
    // revalued at 0.900000 (900_000 micros) -> 10000 cents (100.00 EUR) loss.
    const res = computeHgb256aUnrealizedLossMinor(100000n, 1_000_000n, 900_000n);
    expect(res.unrealizedGainMinor).toBe(0n);
    expect(res.unrealizedLossMinor).toBe(10000n);
    expect(res.dayOneReversalMinor).toBe(10000n);

    // Rate rises -> unrealized gain MUST remain 0n under HGB §256a imparity
    const upRes = computeHgb256aUnrealizedLossMinor(100000n, 1_000_000n, 1_100_000n);
    expect(upRes.unrealizedGainMinor).toBe(0n);
    expect(upRes.unrealizedLossMinor).toBe(0n);
    expect(upRes.dayOneReversalMinor).toBe(0n);
  });

  it('validates EN 16931 / XRechnung 3.0 mandatory business terms and bigint totals', () => {
    const valid = validateEn16931PreFlight({
      invoiceId: 'INV-2027-0001',
      issueDate: '2027-01-15',
      invoiceTypeCode: '380',
      currencyCode: 'EUR',
      sellerName: 'Roxira GmbH',
      sellerTaxId: 'DE123456789',
      buyerName: 'Kunde AG',
      paymentMeansCode: '30',
      netTotalMinor: 100000n,
      vatTotalMinor: 19000n,
      grossTotalMinor: 119000n,
    });
    expect(valid.valid).toBe(true);
    expect(valid.violations).toHaveLength(0);

    const invalid = validateEn16931PreFlight({
      invoiceId: 'INV-2027-0002',
      issueDate: '2027-01-15',
      invoiceTypeCode: '380',
      currencyCode: 'EUR',
      sellerName: 'Roxira GmbH',
      sellerTaxId: 'DE123456789',
      buyerName: 'Kunde AG',
      paymentMeansCode: '30',
      netTotalMinor: 100000n,
      vatTotalMinor: 19000n,
      grossTotalMinor: 120000n, // mismatch
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.violations.some((v) => v.code === 'BR-CO-15')).toBe(true);
  });
});
