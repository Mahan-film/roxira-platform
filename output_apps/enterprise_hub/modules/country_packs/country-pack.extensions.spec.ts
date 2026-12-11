import { CountryPackRegistry } from './country-pack.registry';
import { CountryPack, CountryPackError, CountryPackExtensions } from './country-pack.types';
import { createTestPack, TEST_COUNTRY } from './xx/xx.pack';

const validExtensions = (): CountryPackExtensions => ({
  chartMapping: { scheme: 'STATUTORY_V1', defaultChartKey: 'default' },
  taxEngine: { regime: 'VAT_AND_WHT', supportsReverseCharge: true },
  eInvoiceProfile: { format: 'STRUCTURED_XML', cancelWindowHours: 72 },
  payrollProfile: { exportFormat: 'STATUTORY_LIST', usesCumulativeTax: true },
  valuationStandard: {
    standard: 'IFRS_IAS21',
    dayOneAutoReversal: true,
    recognizeUnrealizedGains: true,
  },
  entityDimensionHooks: {
    companyIdColumn: 'company_id',
    requireCompanyId: true,
    branchIdColumn: 'branch_id',
    requireBranchId: false,
  },
  dimensionHooks: {
    kost1Key: 'KOST1',
    kost2Key: 'KOST2',
    maxLength: 36,
    requiredOnPnL: false,
  },
  numberingPolicy: {
    partitionBy: ['tenant_id', 'company_id', 'branch_id', 'doc_type', 'fiscal_year'],
    immutableAfterPost: true,
  },
  paymentRailPolicy: { settlementLagDays: 1, splitFeesOnClear: true },
  archivePolicy: { retentionYears: 10, auditFormat: 'AUDIT_V1' },
});

describe('10-point CountryPack extension & entity/cost-center hooks', () => {
  it('registers, validates, and deep-freezes all 10 extension points', () => {
    const registry = new CountryPackRegistry(TEST_COUNTRY);
    const pack: CountryPack = { ...createTestPack(), extensions: validExtensions() };
    registry.register(pack);
    const stored = registry.get(TEST_COUNTRY);
    expect(stored.extensions?.entityDimensionHooks).toEqual({
      companyIdColumn: 'company_id',
      requireCompanyId: true,
      branchIdColumn: 'branch_id',
      requireBranchId: false,
    });
    expect(stored.extensions?.dimensionHooks.kost1Key).toBe('KOST1');
    expect(stored.extensions?.dimensionHooks.kost2Key).toBe('KOST2');
    expect(Object.isFrozen(stored.extensions)).toBe(true);
    expect(() => {
      (stored.extensions!.dimensionHooks as { kost1Key: string }).kost1Key = 'X';
    }).toThrow(TypeError);
  });

  it('rejects malformed entity, KOST1/KOST2, or archive extension fields', () => {
    const registry = new CountryPackRegistry(TEST_COUNTRY);
    const badKost: CountryPack = {
      ...createTestPack(),
      extensions: {
        ...validExtensions(),
        dimensionHooks: { kost1Key: '', maxLength: 0, requiredOnPnL: false },
      },
    };
    expect(() => registry.register(badKost)).toThrow(CountryPackError);

    const badArchive: CountryPack = {
      ...createTestPack(),
      extensions: {
        ...validExtensions(),
        archivePolicy: { retentionYears: 0, auditFormat: '' },
      },
    };
    expect(() => registry.register(badArchive)).toThrow(CountryPackError);
  });
});
