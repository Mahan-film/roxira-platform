import {
  AspAdapterRegistry,
  AspConfigurationError,
  AspIdempotencyConflictError,
  AspInvalidStatusTransitionError,
  AspSubmissionNotFoundError,
  AspTenantIsolationError,
  AspTenantScopeRunner,
  assertAspStatusTransition,
  classifyAspRejection,
  computeAspPayloadDigest,
  EInvoicingAspAdapter,
  isTerminalAspStatus,
  SUPPORTED_EINVOICING_PROFILES,
} from './asp-adapter.registry';
import {
  assertOmExtensionMatchesPackConfig,
  computeOmVatBaisa,
  formatOmrBaisa,
  isOmTenPointChecklistComplete,
  OM_2027_EXTENSION,
  parseOmrBaisa,
  resolveOmVatRateBps,
  validateOmanVatId,
  validatePintOmPreFlight,
} from './pint-om-extension';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CRED_REF_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CRED_REF_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeMockAdapter(
  providerId: string,
  supportedProfiles: EInvoicingAspAdapter['supportedProfiles'],
  submitImpl?: EInvoicingAspAdapter['submit'],
): EInvoicingAspAdapter & { submitMock: jest.Mock } {
  const submitMock = jest.fn(
    submitImpl ??
      (async (req) => ({
        providerSubmissionId: `${providerId}-${req.invoiceId}`,
        status: 'SUBMITTED' as const,
      })),
  );
  return {
    providerId,
    supportedProfiles,
    submit: submitMock,
    pollStatus: jest.fn(async (providerSubmissionId) => ({
      providerSubmissionId,
      status: 'CLEARED' as const,
      updatedAt: '2027-04-01T10:05:00.000Z',
    })),
    submitMock,
  };
}

function makeRecordingTenantScope(): { runner: AspTenantScopeRunner; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    runner: {
      async run<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
        calls.push(tenantId);
        return fn();
      },
    },
  };
}

describe('Oman PINT OM 2027 extension & 3-decimal baisa arithmetic (#1138)', () => {
  it('exposes complete PINT_OM_UBL_2_1 extension with 3-decimal OMR and 10-year OTA archive', () => {
    expect(OM_2027_EXTENSION.packCode).toBe('OM');
    expect(OM_2027_EXTENSION.effectiveFrom).toBe('2027-04-01');
    expect(OM_2027_EXTENSION.currency).toBe('OMR');
    expect(OM_2027_EXTENSION.currencyDecimals).toBe(3);
    expect(OM_2027_EXTENSION.minorUnitName).toBe('baisa');
    expect(OM_2027_EXTENSION.minorUnitsPerMajor).toBe(1000n);
    expect(OM_2027_EXTENSION.archivePolicy.regime).toBe('OTA_OM_STATUTORY');
    expect(OM_2027_EXTENSION.archivePolicy.retentionYears).toBe(10);
    expect(OM_2027_EXTENSION.archivePolicy.immutableAuditTrail).toBe(true);
    expect(OM_2027_EXTENSION.eInvoicing.standard).toBe('PINT_OM_UBL_2_1');
    expect(OM_2027_EXTENSION.eInvoicing.specStatus).toBe('DRAFT_PENDING_OTA_PUBLICATION');
    expect(isOmTenPointChecklistComplete(OM_2027_EXTENSION)).toBe(true);
  });

  it('stays aligned with shared ISO 4217 exponents and gulf-packs.v1.json', () => {
    expect(() => assertOmExtensionMatchesPackConfig()).not.toThrow();
  });

  it('computes 5% standard and 0% zero-rated VAT in pure bigint baisa with half-up rounding', () => {
    // 100.000 OMR = 100_000n baisa -> 5% = 5.000 OMR (5_000n baisa)
    expect(computeOmVatBaisa(100_000n, 500n)).toBe(5_000n);
    // Boundary half-up: 10n * 500n = 5000n -> (5000n + 5000n) / 10000n = 1n baisa
    expect(computeOmVatBaisa(10n, 500n)).toBe(1n);
    // Below half: 9n * 500n = 4500n -> (4500n + 5000n) / 10000n = 0n baisa
    expect(computeOmVatBaisa(9n, 500n)).toBe(0n);
    // Zero-rated: 0n regardless of net
    expect(computeOmVatBaisa(250_750n, 0n)).toBe(0n);
    // Invalid inputs fail closed
    expect(() => computeOmVatBaisa(-1n, 500n)).toThrow(RangeError);
    expect(() => computeOmVatBaisa(1000n, 10_001n)).toThrow(RangeError);
    expect(() => computeOmVatBaisa(1000n, -5n)).toThrow(RangeError);
  });

  it('resolves effective-dated Oman VAT rates and fails closed before effective date', () => {
    expect(resolveOmVatRateBps('standard', '2021-04-15')).toBeNull();
    expect(resolveOmVatRateBps('standard', '2021-04-16')).toBe(500n);
    expect(resolveOmVatRateBps('standard', '2027-04-01')).toBe(500n);
    expect(resolveOmVatRateBps('zero_rated', '2027-04-01')).toBe(0n);
    expect(resolveOmVatRateBps('standard', 'invalid-date')).toBeNull();
  });

  it('formats and parses OMR strictly at 3 decimal places (baisa)', () => {
    expect(formatOmrBaisa(1_000n)).toBe('1.000');
    expect(formatOmrBaisa(5n)).toBe('0.005');
    expect(parseOmrBaisa('12.345')).toBe(12_345n);
    expect(() => parseOmrBaisa('12.3456')).toThrow();
  });

  it('validates Oman Tax Authority VAT registration identifiers', () => {
    expect(validateOmanVatId('OM1234567890')).toEqual({
      valid: true,
      normalized: 'OM1234567890',
    });
    expect(validateOmanVatId(' om 1234567890 ')).toEqual({
      valid: true,
      normalized: 'OM1234567890',
    });
    expect(validateOmanVatId('AE1234567890').valid).toBe(false);
    expect(validateOmanVatId('OM12345').valid).toBe(false);
    expect(validateOmanVatId('').valid).toBe(false);
    expect(validateOmanVatId(null).valid).toBe(false);
  });

  it('passes pre-flight validation for valid standard 5% and zero-rated PINT OM invoices', () => {
    const standard = validatePintOmPreFlight({
      invoiceId: 'OM-2027-0001',
      issueDate: '2027-04-10',
      invoiceTypeCode: '380',
      currencyCode: 'OMR',
      sellerName: 'Muscat Trading LLC',
      sellerTaxId: 'OM1234567890',
      buyerName: 'Salalah Logistics SAOC',
      buyerTaxId: 'OM0987654321',
      paymentMeansCode: '30',
      vatCategoryCode: 'S',
      netTotalBaisa: 12_345n,
      vatTotalBaisa: 617n, // (12345 * 500 + 5000) / 10000 = 617n
      grossTotalBaisa: 12_962n,
    });
    expect(standard.valid).toBe(true);
    expect(standard.violations).toHaveLength(0);
    expect(standard.formattedTotals).toEqual({
      net: '12.345',
      vat: '0.617',
      gross: '12.962',
    });

    const zeroRated = validatePintOmPreFlight({
      invoiceId: 'OM-2027-0002',
      issueDate: '2027-04-10',
      invoiceTypeCode: '380',
      currencyCode: 'OMR',
      sellerName: 'Muscat Trading LLC',
      sellerTaxId: 'OM1234567890',
      buyerName: 'Overseas Buyer Ltd',
      paymentMeansCode: '30',
      vatCategoryCode: 'Z',
      netTotalBaisa: 50_000n,
      vatTotalBaisa: 0n,
      grossTotalBaisa: 50_000n,
    });
    expect(zeroRated.valid).toBe(true);
  });

  it('rejects missing BT fields, non-OMR currency, and negative baisa totals', () => {
    const res = validatePintOmPreFlight({
      currencyCode: 'AED',
      sellerTaxId: 'BAD-VAT',
      buyerTaxId: 'BAD-BUYER',
      netTotalBaisa: -100n,
      vatTotalBaisa: 0n,
      grossTotalBaisa: -100n,
    });
    expect(res.valid).toBe(false);
    const codes = res.violations.map((v) => v.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'BR-1',
        'BR-2',
        'BR-3',
        'BR-OM-CUR',
        'BR-6',
        'BR-OM-VAT-1',
        'BR-OM-VAT-2',
        'BR-7',
        'BR-49',
        'BR-CO-10',
      ]),
    );
  });

  it('enforces exact totals by default and applies configurable baisa-gap tolerance only when opted in', () => {
    const baseInvoice = {
      invoiceId: 'OM-2027-0003',
      issueDate: '2027-04-10',
      invoiceTypeCode: '380',
      currencyCode: 'OMR',
      sellerName: 'Muscat Trading LLC',
      sellerTaxId: 'OM1234567890',
      buyerName: 'Buyer LLC',
      paymentMeansCode: '30',
      vatCategoryCode: 'S' as const,
      netTotalBaisa: 10_000n,
      vatTotalBaisa: 501n, // 1 baisa above exact 500n
      grossTotalBaisa: 10_500n, // 1 baisa drift vs net + vat
    };

    const strict = validatePintOmPreFlight(baseInvoice);
    expect(strict.valid).toBe(false);
    expect(strict.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(['BR-CO-15', 'BR-OM-VAT-CALC']),
    );

    const tolerated = validatePintOmPreFlight(baseInvoice, { baisaGapToleranceMinor: 1n });
    expect(tolerated.valid).toBe(true);

    const overTolerance = validatePintOmPreFlight(
      { ...baseInvoice, vatTotalBaisa: 502n },
      { baisaGapToleranceMinor: 1n },
    );
    expect(overTolerance.valid).toBe(false);
    expect(overTolerance.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(['BR-CO-15', 'BR-OM-VAT-CALC']),
    );
  });
});

describe('BYO-ASP E-Invoicing Adapter Registry (#1137)', () => {
  it('registers and queries adapters across all 5 canonical profiles', () => {
    const registry = new AspAdapterRegistry();
    const adapter = makeMockAdapter('multi-asp', SUPPORTED_EINVOICING_PROFILES);
    registry.registerAdapter(adapter);

    for (const profile of SUPPORTED_EINVOICING_PROFILES) {
      expect(registry.listAdaptersForProfile(profile)).toHaveLength(1);
    }
    expect(SUPPORTED_EINVOICING_PROFILES).toEqual([
      'PEPPOL_PINT_AE',
      'PEPPOL_PINT_OM',
      'ZATCA_FATOORA',
      'LHDN_MYINVOIS',
      'XRECHNUNG_PEPPOL',
    ]);
  });

  it('rejects non-UUID plaintext credential material in credentialRefId (fail closed)', async () => {
    const registry = new AspAdapterRegistry();
    registry.registerAdapter(makeMockAdapter('asp-one', ['PEPPOL_PINT_OM']));

    await expect(
      registry.bindTenantProvider({
        tenantId: TENANT_A,
        entityTin: 'OM1234567890',
        profile: 'PEPPOL_PINT_OM',
        providerId: 'asp-one',
        credentialRefId: 'sk_live_plaintext_should_be_rejected',
        environment: 'sandbox',
      }),
    ).rejects.toThrow(AspConfigurationError);
  });

  it('switches a tenant ASP provider by binding update only without affecting another tenant', async () => {
    const registry = new AspAdapterRegistry();
    const aspOne = makeMockAdapter('asp-one', ['PEPPOL_PINT_OM']);
    const aspTwo = makeMockAdapter('asp-two', ['PEPPOL_PINT_OM']);
    registry.registerAdapter(aspOne);
    registry.registerAdapter(aspTwo);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      providerId: 'asp-one',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });
    await registry.bindTenantProvider({
      tenantId: TENANT_B,
      entityTin: 'OM9999999999',
      profile: 'PEPPOL_PINT_OM',
      providerId: 'asp-one',
      credentialRefId: CRED_REF_2,
      environment: 'sandbox',
    });

    // Switch Tenant A to asp-two purely via binding config
    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      providerId: 'asp-two',
      credentialRefId: CRED_REF_1,
      environment: 'production',
    });

    const resA = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      invoiceId: 'INV-A1',
      idempotencyKey: 'idem-switch-1',
      payloadFormat: 'XML',
      payload: '<Invoice><ID>INV-A1</ID></Invoice>',
    });
    const resB = await registry.submitInvoice({
      tenantId: TENANT_B,
      entityTin: 'OM9999999999',
      profile: 'PEPPOL_PINT_OM',
      invoiceId: 'INV-B1',
      idempotencyKey: 'idem-switch-1',
      payloadFormat: 'XML',
      payload: '<Invoice><ID>INV-B1</ID></Invoice>',
    });

    expect(resA.submission.providerId).toBe('asp-two');
    expect(resB.submission.providerId).toBe('asp-one');
    expect(aspTwo.submitMock).toHaveBeenCalledTimes(1);
    expect(aspOne.submitMock).toHaveBeenCalledTimes(1);
  });

  it('executes every tenant operation inside TenantScope and fails closed on missing tenantId', async () => {
    const { runner, calls } = makeRecordingTenantScope();
    const registry = new AspAdapterRegistry({ tenantScope: runner });
    registry.registerAdapter(makeMockAdapter('asp-one', ['PEPPOL_PINT_AE']));

    await expect(
      registry.bindTenantProvider({
        tenantId: '',
        entityTin: 'AE100200300',
        profile: 'PEPPOL_PINT_AE',
        providerId: 'asp-one',
        credentialRefId: CRED_REF_1,
        environment: 'sandbox',
      }),
    ).rejects.toThrow(AspTenantIsolationError);

    await expect(registry.getTenantBinding('not-a-uuid', 'AE100200300', 'PEPPOL_PINT_AE')).rejects.toThrow(
      AspTenantIsolationError,
    );
    await expect(registry.listSubmissions('')).rejects.toThrow(AspTenantIsolationError);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'AE100200300',
      profile: 'PEPPOL_PINT_AE',
      providerId: 'asp-one',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });
    await registry.getTenantBinding(TENANT_A, 'AE100200300', 'PEPPOL_PINT_AE');
    await registry.listSubmissions(TENANT_A);

    expect(calls).toEqual([TENANT_A, TENANT_A, TENANT_A]);
  });

  it('isolates submissions across tenants so Tenant B cannot access Tenant A records', async () => {
    const registry = new AspAdapterRegistry();
    registry.registerAdapter(makeMockAdapter('asp-one', ['ZATCA_FATOORA']));

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: '300000000000003',
      profile: 'ZATCA_FATOORA',
      providerId: 'asp-one',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    const created = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: '300000000000003',
      profile: 'ZATCA_FATOORA',
      invoiceId: 'KSA-1',
      idempotencyKey: 'ksa-idem-1',
      payloadFormat: 'XML',
      payload: '<Invoice>1</Invoice>',
    });

    await expect(registry.getSubmission(TENANT_B, created.submission.submissionId)).rejects.toThrow(
      AspSubmissionNotFoundError,
    );
    await expect(
      registry.transitionSubmissionStatus(TENANT_B, created.submission.submissionId, 'CLEARED'),
    ).rejects.toThrow(AspSubmissionNotFoundError);
    expect(await registry.listSubmissions(TENANT_B)).toHaveLength(0);
    expect(await registry.listSubmissions(TENANT_A)).toHaveLength(1);
  });

  it('replays identical JSON payloads deterministically regardless of key order', async () => {
    const registry = new AspAdapterRegistry();
    const adapter = makeMockAdapter('asp-my', ['LHDN_MYINVOIS']);
    registry.registerAdapter(adapter);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'C1234567890',
      profile: 'LHDN_MYINVOIS',
      providerId: 'asp-my',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    const first = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'C1234567890',
      profile: 'LHDN_MYINVOIS',
      invoiceId: 'MY-100',
      idempotencyKey: 'my-idem-1',
      payloadFormat: 'JSON',
      payload: { b: 2, a: { y: true, x: 'ok' } },
    });

    const second = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'C1234567890',
      profile: 'LHDN_MYINVOIS',
      invoiceId: 'MY-100',
      idempotencyKey: 'my-idem-1',
      payloadFormat: 'JSON',
      payload: { a: { x: 'ok', y: true }, b: 2 },
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.submission.submissionId).toBe(first.submission.submissionId);
    expect(adapter.submitMock).toHaveBeenCalledTimes(1);
  });

  it('throws HTTP 409 AspIdempotencyConflictError when reusing an idempotency key with altered XML or JSON', async () => {
    const registry = new AspAdapterRegistry();
    registry.registerAdapter(makeMockAdapter('asp-de', ['XRECHNUNG_PEPPOL']));

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'DE123456789',
      profile: 'XRECHNUNG_PEPPOL',
      providerId: 'asp-de',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'DE123456789',
      profile: 'XRECHNUNG_PEPPOL',
      invoiceId: 'DE-1',
      idempotencyKey: 'de-xml-key',
      payloadFormat: 'XML',
      payload: '<Invoice><Total>100.00</Total></Invoice>',
    });

    let caughtXml: unknown;
    try {
      await registry.submitInvoice({
        tenantId: TENANT_A,
        entityTin: 'DE123456789',
        profile: 'XRECHNUNG_PEPPOL',
        invoiceId: 'DE-1',
        idempotencyKey: 'de-xml-key',
        payloadFormat: 'XML',
        payload: '<Invoice><Total>101.00</Total></Invoice>',
      });
    } catch (err) {
      caughtXml = err;
    }
    expect(caughtXml).toBeInstanceOf(AspIdempotencyConflictError);
    expect((caughtXml as AspIdempotencyConflictError).getStatus()).toBe(409);

    const digest1 = computeAspPayloadDigest(TENANT_A, 'DE123456789', 'XRECHNUNG_PEPPOL', 'JSON', {
      totalMinor: '10000',
    });
    const digest2 = computeAspPayloadDigest(TENANT_A, 'DE123456789', 'XRECHNUNG_PEPPOL', 'JSON', {
      totalMinor: '10001',
    });
    expect(digest1).not.toBe(digest2);
  });

  it('enforces the canonical status state machine and locks terminal states', async () => {
    const registry = new AspAdapterRegistry();
    registry.registerAdapter(makeMockAdapter('asp-om', ['PEPPOL_PINT_OM']));
    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      providerId: 'asp-om',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    const created = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      invoiceId: 'OM-SM-1',
      idempotencyKey: 'sm-key-1',
      payloadFormat: 'XML',
      payload: '<Invoice>SM</Invoice>',
    });
    expect(created.submission.status).toBe('SUBMITTED');

    const cleared = await registry.transitionSubmissionStatus(
      TENANT_A,
      created.submission.submissionId,
      'CLEARED',
    );
    expect(cleared.status).toBe('CLEARED');
    expect(cleared.statusHistory).toEqual(['QUEUED', 'SUBMITTED', 'CLEARED']);
    expect(isTerminalAspStatus('CLEARED')).toBe(true);
    expect(isTerminalAspStatus('REPORTED')).toBe(true);
    expect(isTerminalAspStatus('REJECTED_FINAL')).toBe(true);

    await expect(
      registry.transitionSubmissionStatus(TENANT_A, created.submission.submissionId, 'SUBMITTED'),
    ).rejects.toThrow(AspInvalidStatusTransitionError);
    expect(() => assertAspStatusTransition('REPORTED', 'REJECTED_RETRYABLE')).toThrow(
      AspInvalidStatusTransitionError,
    );
    expect(() => assertAspStatusTransition('REJECTED_FINAL', 'QUEUED')).toThrow(
      AspInvalidStatusTransitionError,
    );
  });

  it('classifies retryable vs final rejections and records retry recovery path', async () => {
    expect(classifyAspRejection(undefined, 429)).toBe('REJECTED_RETRYABLE');
    expect(classifyAspRejection(undefined, 503)).toBe('REJECTED_RETRYABLE');
    expect(classifyAspRejection('NETWORK_TIMEOUT')).toBe('REJECTED_RETRYABLE');
    expect(classifyAspRejection(undefined, 400)).toBe('REJECTED_FINAL');
    expect(classifyAspRejection(undefined, 422)).toBe('REJECTED_FINAL');
    expect(classifyAspRejection('SCHEMA_INVALID')).toBe('REJECTED_FINAL');

    const registry = new AspAdapterRegistry();
    const flakyAdapter = makeMockAdapter('asp-flaky', ['PEPPOL_PINT_OM'], async () => {
      throw Object.assign(new Error('Upstream timeout'), { code: 'NETWORK_TIMEOUT', status: 503 });
    });
    registry.registerAdapter(flakyAdapter);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      providerId: 'asp-flaky',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    const failed = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'OM1234567890',
      profile: 'PEPPOL_PINT_OM',
      invoiceId: 'OM-FLAKY-1',
      idempotencyKey: 'flaky-key-1',
      payloadFormat: 'XML',
      payload: '<Invoice>RetryMe</Invoice>',
    });
    expect(failed.submission.status).toBe('REJECTED_RETRYABLE');

    const requeued = await registry.transitionSubmissionStatus(
      TENANT_A,
      failed.submission.submissionId,
      'QUEUED',
    );
    const resubmitted = await registry.transitionSubmissionStatus(
      TENANT_A,
      requeued.submissionId,
      'SUBMITTED',
    );
    const reported = await registry.transitionSubmissionStatus(
      TENANT_A,
      resubmitted.submissionId,
      'REPORTED',
    );
    expect(reported.statusHistory).toEqual([
      'QUEUED',
      'REJECTED_RETRYABLE',
      'QUEUED',
      'SUBMITTED',
      'REPORTED',
    ]);
  });

  it('fails closed when tenant binding is disabled or provider does not support the profile', async () => {
    const registry = new AspAdapterRegistry();
    registry.registerAdapter(makeMockAdapter('ae-only', ['PEPPOL_PINT_AE']));

    await expect(
      registry.bindTenantProvider({
        tenantId: TENANT_A,
        entityTin: 'OM1234567890',
        profile: 'PEPPOL_PINT_OM',
        providerId: 'ae-only',
        credentialRefId: CRED_REF_1,
        environment: 'sandbox',
      }),
    ).rejects.toThrow(AspConfigurationError);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'AE123456789',
      profile: 'PEPPOL_PINT_AE',
      providerId: 'ae-only',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
      enabled: false,
    });

    await expect(
      registry.submitInvoice({
        tenantId: TENANT_A,
        entityTin: 'AE123456789',
        profile: 'PEPPOL_PINT_AE',
        invoiceId: 'AE-DISABLED',
        idempotencyKey: 'ae-disabled-1',
        payloadFormat: 'XML',
        payload: '<Invoice>Disabled</Invoice>',
      }),
    ).rejects.toThrow(AspConfigurationError);
  });

  it('fails closed with REJECTED_FINAL when adapter throws a 422 schema rejection', async () => {
    const registry = new AspAdapterRegistry();
    const strictAdapter = makeMockAdapter('asp-strict', ['PEPPOL_PINT_AE'], async () => {
      throw Object.assign(new Error('BR-CO-15 mismatch'), { code: 'SCHEMA_INVALID', status: 422 });
    });
    registry.registerAdapter(strictAdapter);

    await registry.bindTenantProvider({
      tenantId: TENANT_A,
      entityTin: 'AE123456789',
      profile: 'PEPPOL_PINT_AE',
      providerId: 'asp-strict',
      credentialRefId: CRED_REF_1,
      environment: 'sandbox',
    });

    const result = await registry.submitInvoice({
      tenantId: TENANT_A,
      entityTin: 'AE123456789',
      profile: 'PEPPOL_PINT_AE',
      invoiceId: 'AE-BAD-1',
      idempotencyKey: 'ae-bad-1',
      payloadFormat: 'XML',
      payload: '<Invoice>Bad</Invoice>',
    });
    expect(result.submission.status).toBe('REJECTED_FINAL');
    expect(result.submission.rejectionCode).toBe('SCHEMA_INVALID');
  });
});
