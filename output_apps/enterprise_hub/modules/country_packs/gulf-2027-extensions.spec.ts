import {
  AE_2027_EXTENSION,
  computeVatMinorHalfUp,
  computeZatcaInvoiceHashBase64,
  decodeZatcaTlvBase64,
  encodeZatcaTlvBase64,
  encodeZatcaTlvField,
  isGulfTenPointChecklistComplete,
  isValidSaudiVatNumber,
  isValidUaeTrn,
  resolveGulfArchiveRetentionYears,
  SA_2027_EXTENSION,
  validatePintAeInvoicePreflight,
  validateZatcaWave25Preflight,
  verifyZatcaHashChain,
  ZATCA_GENESIS_PIH_BASE64,
  ZatcaTlvError,
} from './gulf-2027-extensions';

describe('Gulf 2027 CountryPackExtensions (UAE PINT AE & Saudi ZATCA Wave 25)', () => {
  it('satisfies all 10 readiness checklist points and statutory metadata for AE and SA', () => {
    expect(isGulfTenPointChecklistComplete(AE_2027_EXTENSION)).toBe(true);
    expect(isGulfTenPointChecklistComplete(SA_2027_EXTENSION)).toBe(true);

    expect(AE_2027_EXTENSION.packCode).toBe('AE');
    expect(AE_2027_EXTENSION.effectiveFrom).toBe('2027-01-01');
    expect(AE_2027_EXTENSION.eInvoicing.standard).toBe('PINT_AE_UBL_2_1');
    expect(AE_2027_EXTENSION.currencyCode).toBe('AED');
    expect(AE_2027_EXTENSION.currencyMinorDecimals).toBe(2);
    expect(AE_2027_EXTENSION.fxValuation.standard).toBe('IFRS_IAS21');
    expect(AE_2027_EXTENSION.costCenters.primaryHook).toBe('KOST1');
    expect(AE_2027_EXTENSION.costCenters.secondaryHook).toBe('KOST2');
    expect(AE_2027_EXTENSION.archivePolicy.regime).toBe('FTA_AE_STATUTORY');
    expect(resolveGulfArchiveRetentionYears(AE_2027_EXTENSION)).toBe(5);
    expect(resolveGulfArchiveRetentionYears(AE_2027_EXTENSION, { isRealEstate: true })).toBe(15);

    expect(SA_2027_EXTENSION.packCode).toBe('SA');
    expect(SA_2027_EXTENSION.effectiveFrom).toBe('2027-02-01');
    expect(SA_2027_EXTENSION.eInvoicing.standard).toBe('ZATCA_FATOORA_UBL_2_1');
    expect(SA_2027_EXTENSION.currencyCode).toBe('SAR');
    expect(SA_2027_EXTENSION.currencyMinorDecimals).toBe(2);
    expect(SA_2027_EXTENSION.fxValuation.standard).toBe('IFRS_IAS21');
    expect(SA_2027_EXTENSION.archivePolicy.regime).toBe('ZATCA_SA_STATUTORY');
    expect(resolveGulfArchiveRetentionYears(SA_2027_EXTENSION)).toBe(6);
  });

  it('validates 15-digit UAE TRN and 15-digit Saudi VAT (3...3) identifiers fail-closed', () => {
    expect(isValidUaeTrn('100123456789012')).toBe(true);
    expect(isValidUaeTrn('10012345678901')).toBe(false);
    expect(isValidUaeTrn('1001234567890123')).toBe(false);
    expect(isValidUaeTrn('10012345678901A')).toBe(false);
    expect(isValidUaeTrn(undefined)).toBe(false);

    expect(isValidSaudiVatNumber('310122393500003')).toBe(true);
    expect(isValidSaudiVatNumber('210122393500003')).toBe(false);
    expect(isValidSaudiVatNumber('310122393500002')).toBe(false);
    expect(isValidSaudiVatNumber('31012239350003')).toBe(false);
    expect(isValidSaudiVatNumber('3101223935000003')).toBe(false);
    expect(isValidSaudiVatNumber(undefined)).toBe(false);
  });

  it('computes pure bigint half-up VAT rounding edges and huge amounts without float drift', () => {
    // 5% (500 bps): 10n * 500n = 5000n -> (5000n + 5000n) / 10000n = 1n (0.005 rounds half-up to 0.01)
    expect(computeVatMinorHalfUp(10n, 500n)).toBe(1n);
    // 5% (500 bps): 9n * 500n = 4500n -> (4500n + 5000n) / 10000n = 0n (0.0045 rounds down to 0.00)
    expect(computeVatMinorHalfUp(9n, 500n)).toBe(0n);

    // 15% (1500 bps): 30n * 1500n = 45000n -> (45000n + 5000n) / 10000n = 5n (0.045 rounds half-up to 0.05)
    expect(computeVatMinorHalfUp(30n, 1500n)).toBe(5n);
    // 15% (1500 bps): 29n * 1500n = 43500n -> (43500n + 5000n) / 10000n = 4n (0.0435 rounds down to 0.04)
    expect(computeVatMinorHalfUp(29n, 1500n)).toBe(4n);

    // Above Number.MAX_SAFE_INTEGER (2^53 - 1) -> exact bigint arithmetic
    const hugeNetMinor = 10_000_000_000_000_010n;
    expect(computeVatMinorHalfUp(hugeNetMinor, 500n)).toBe(500_000_000_000_001n);
    expect(() => computeVatMinorHalfUp(-1n, 500n)).toThrow(RangeError);
  });

  it('validates Peppol PINT AE B2B invoices with 5%, 0%, and reverse-charge lines and rejects TRN/currency/VAT failures', () => {
    const valid = validatePintAeInvoicePreflight({
      invoiceId: 'AE-2027-0001',
      issueDate: '2027-01-15',
      invoiceTypeCode: '380',
      currencyCode: 'AED',
      sellerName: 'Gulf Tech LLC',
      sellerTrn: '100123456789012',
      buyerName: 'Emirates Trading PJSC',
      buyerTrn: '100987654321098',
      costCenterCode: 'DXB-OPS-01',
      lines: [
        { lineId: '1', description: 'Cloud ERP License', netMinor: 100_000n, taxCategory: 'STANDARD_5', vatMinor: 5_000n },
        { lineId: '2', description: 'Export Consulting', netMinor: 50_000n, taxCategory: 'ZERO_RATED', vatMinor: 0n },
        { lineId: '3', description: 'Cross-Border SaaS', netMinor: 25_000n, taxCategory: 'REVERSE_CHARGE', vatMinor: 0n },
      ],
      netTotalMinor: 175_000n,
      vatTotalMinor: 5_000n,
      grossTotalMinor: 180_000n,
    });
    expect(valid.valid).toBe(true);
    expect(valid.violations).toHaveLength(0);
    expect(valid.computedNetMinor).toBe(175_000n);
    expect(valid.computedVatMinor).toBe(5_000n);
    expect(valid.computedGrossMinor).toBe(180_000n);

    // Fail-closed on missing/invalid buyer TRN, currency mismatch, invalid leap date, and VAT mismatch
    const invalid = validatePintAeInvoicePreflight({
      invoiceId: 'AE-2027-0002',
      issueDate: '2027-02-29', // 2027 is not a leap year
      invoiceTypeCode: '380',
      currencyCode: 'USD',
      sellerName: 'Gulf Tech LLC',
      sellerTrn: '100123456789012',
      buyerName: 'Emirates Trading PJSC',
      buyerTrn: '12345', // invalid TRN
      lines: [
        { lineId: '1', description: 'Cloud ERP License', netMinor: 100_000n, taxCategory: 'STANDARD_5' },
      ],
      netTotalMinor: 100_000n,
      vatTotalMinor: 4_900n, // wrong 5% VAT
      grossTotalMinor: 104_900n,
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining([
        'PINT-AE-BT-2',
        'PINT-AE-CURRENCY',
        'PINT-AE-BUYER-TRN',
        'PINT-AE-VAT-MISMATCH',
      ]),
    );
  });

  it('round-trips UTF-8 Arabic seller names in ZATCA TLV Base64 QR and rejects >255-byte overflow and bad tags', () => {
    const arabicSeller = 'شركة الرواد للأنظمة المالية المحدودة';
    const b64 = encodeZatcaTlvBase64({
      sellerName: arabicSeller,
      sellerVatNumber: '310122393500003',
      issueTimestampUtc: '2027-02-10T09:15:30Z',
      grossTotalMinor: 115_005n,
      vatTotalMinor: 15_001n,
    });

    const decoded = decodeZatcaTlvBase64(b64);
    expect(decoded.sellerName).toBe(arabicSeller);
    expect(decoded.sellerVatNumber).toBe('310122393500003');
    expect(decoded.issueTimestampUtc).toBe('2027-02-10T09:15:30Z');
    expect(decoded.grossTotalDecimal).toBe('1150.05');
    expect(decoded.vatTotalDecimal).toBe('150.01');
    expect(decoded.grossTotalMinor).toBe(115_005n);
    expect(decoded.vatTotalMinor).toBe(15_001n);

    // 128 Arabic characters = 256 UTF-8 bytes (> 255 byte TLV bound) -> must throw ZatcaTlvError
    const oversizedArabicName = 'أ'.repeat(128);
    expect(Buffer.from(oversizedArabicName, 'utf8').length).toBe(256);
    expect(() =>
      encodeZatcaTlvBase64({
        sellerName: oversizedArabicName,
        sellerVatNumber: '310122393500003',
        issueTimestampUtc: '2027-02-10T09:15:30Z',
        grossTotalMinor: 11500n,
        vatTotalMinor: 1500n,
      }),
    ).toThrow(ZatcaTlvError);

    // Single-byte tag bounds [1..255]
    expect(() => encodeZatcaTlvField(0, 'abc')).toThrow(ZatcaTlvError);
    expect(() => encodeZatcaTlvField(256, 'abc')).toThrow(ZatcaTlvError);

    // Malformed / truncated Base64 fails closed
    expect(() => decodeZatcaTlvBase64('not-valid-b64!')).toThrow(ZatcaTlvError);
    expect(() => decodeZatcaTlvBase64(b64.slice(0, 8))).toThrow(ZatcaTlvError);
  });

  it('verifies ZATCA SHA-256 PIH hash chain and detects payload tampering or broken links', () => {
    const payload1 = '<Invoice><ID>SA-1</ID><Total>115.00</Total></Invoice>';
    const hash1 = computeZatcaInvoiceHashBase64(payload1);
    const payload2 = '<Invoice><ID>SA-2</ID><Total>230.00</Total></Invoice>';
    const hash2 = computeZatcaInvoiceHashBase64(payload2);

    const validChain = verifyZatcaHashChain([
      {
        invoiceId: 'SA-1',
        canonicalPayload: payload1,
        previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
        invoiceHash: hash1,
      },
      {
        invoiceId: 'SA-2',
        canonicalPayload: payload2,
        previousInvoiceHash: hash1,
        invoiceHash: hash2,
      },
    ]);
    expect(validChain.valid).toBe(true);
    expect(validChain.verifiedCount).toBe(2);
    expect(validChain.lastInvoiceHash).toBe(hash2);

    // Tamper payload1 after hashing -> must detect hash mismatch
    const tamperedPayload = verifyZatcaHashChain([
      {
        invoiceId: 'SA-1',
        canonicalPayload: '<Invoice><ID>SA-1</ID><Total>999.00</Total></Invoice>',
        previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
        invoiceHash: hash1,
      },
    ]);
    expect(tamperedPayload.valid).toBe(false);
    expect(tamperedPayload.violations.some((v) => v.code === 'ZATCA-PIH-HASH-MISMATCH')).toBe(true);

    // Break PIH link on entry 2 -> must detect chain break
    const brokenLink = verifyZatcaHashChain([
      {
        invoiceId: 'SA-1',
        canonicalPayload: payload1,
        previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
        invoiceHash: hash1,
      },
      {
        invoiceId: 'SA-2',
        canonicalPayload: payload2,
        previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64, // wrong PIH, should be hash1
        invoiceHash: hash2,
      },
    ]);
    expect(brokenLink.valid).toBe(false);
    expect(brokenLink.verifiedCount).toBe(1);
    expect(brokenLink.violations.some((v) => v.code === 'ZATCA-PIH-CHAIN-BROKEN')).toBe(true);
  });

  it('validates ZATCA Wave 25 B2B invoice with 15% bigint VAT, PIH linkage, and deterministic TLV QR', () => {
    const canonicalPayload = '<Invoice><ID>SA-2027-0001</ID><Currency>SAR</Currency><Net>200.00</Net></Invoice>';
    const invoiceHash = computeZatcaInvoiceHashBase64(canonicalPayload);

    const valid = validateZatcaWave25Preflight({
      invoiceId: 'SA-2027-0001',
      issueTimestampUtc: '2027-02-01T14:20:00Z',
      invoiceTypeCode: '388',
      currencyCode: 'SAR',
      sellerName: 'شركة الرياض للتقنية',
      sellerVatNumber: '310122393500003',
      buyerName: 'شركة جدة للتجارة',
      buyerVatNumber: '300000000000003',
      lines: [
        { lineId: '1', description: 'Enterprise Subscription', netMinor: 20_000n, taxCategory: 'STANDARD_15', vatMinor: 3_000n },
        { lineId: '2', description: 'Export Services', netMinor: 10_000n, taxCategory: 'ZERO_RATED', vatMinor: 0n },
      ],
      netTotalMinor: 30_000n,
      vatTotalMinor: 3_000n,
      grossTotalMinor: 33_000n,
      canonicalPayload,
      previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
      expectedPreviousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
      invoiceHash,
    });
    expect(valid.valid).toBe(true);
    expect(valid.violations).toHaveLength(0);
    expect(valid.qrTlvBase64).toBeDefined();
    const qr = decodeZatcaTlvBase64(valid.qrTlvBase64!);
    expect(qr.grossTotalMinor).toBe(33_000n);
    expect(qr.vatTotalMinor).toBe(3_000n);

    // Reject broken expectedPreviousInvoiceHash and wrong 15% VAT
    const broken = validateZatcaWave25Preflight({
      invoiceId: 'SA-2027-0002',
      issueTimestampUtc: '2027-02-01T14:25:00Z',
      invoiceTypeCode: '388',
      currencyCode: 'SAR',
      sellerName: 'شركة الرياض للتقنية',
      sellerVatNumber: '310122393500003',
      buyerName: 'شركة جدة للتجارة',
      buyerVatNumber: '300000000000003',
      lines: [
        { lineId: '1', description: 'Enterprise Subscription', netMinor: 20_000n, taxCategory: 'STANDARD_15' },
      ],
      netTotalMinor: 20_000n,
      vatTotalMinor: 1_000n, // wrong (5% instead of 15%)
      grossTotalMinor: 21_000n,
      canonicalPayload,
      previousInvoiceHash: ZATCA_GENESIS_PIH_BASE64,
      expectedPreviousInvoiceHash: invoiceHash, // mismatch
      invoiceHash,
    });
    expect(broken.valid).toBe(false);
    expect(broken.qrTlvBase64).toBeUndefined();
    expect(broken.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(['ZATCA-PIH-MISMATCH', 'ZATCA-VAT-MISMATCH']),
    );
  });
});
