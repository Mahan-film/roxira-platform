import { CountryPackRegistry } from '../country-pack.registry';
import { validateCountryPack } from '../country-pack.validation';
import { createGermanyPack } from './de.pack';
import { DE_VAT_RATES } from './de-vat';
import { DE_SKR03_ACCOUNTS, DE_SKR03_CHART_TEMPLATE, DE_SKR03_GROUPS, DE_TAX_CODES, DE_USTVA_FORM_YEAR } from './de-skr03';

describe('DE pack slice 1: SKR03 chart and VAT codes', () => {
  const byCode = new Map(DE_SKR03_CHART_TEMPLATE.accounts.map((a) => [a.code, a]));

  it('has unique account numbers and valid parents', () => {
    const codes = DE_SKR03_CHART_TEMPLATE.accounts.map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const a of DE_SKR03_CHART_TEMPLATE.accounts) {
      if (a.parentCode !== null) expect(byCode.has(a.parentCode)).toBe(true);
    }
  });

  it('uses 4-numeral SKR03 numbers for postable accounts and short codes for headers only', () => {
    for (const a of DE_SKR03_ACCOUNTS) expect(a.code).toMatch(/^\d{4}$/);
    for (const g of DE_SKR03_GROUPS) expect(g.code).toMatch(/^\d{1,2}$/);
  });

  it('keeps each account type consistent with its parent header', () => {
    for (const a of DE_SKR03_ACCOUNTS) {
      expect(byCode.get(a.parentCode as string)?.accountType).toBe(a.accountType);
    }
  });

  it('registers inside the DE pack and passes pack validation', () => {
    const pack = createGermanyPack();
    expect(() => validateCountryPack(pack)).not.toThrow();
    expect(pack.chartTemplates.map((t) => t.key)).toContain('de-skr03');
    const registry = new CountryPackRegistry('DE');
    registry.register(pack);
    expect(registry.get('DE').chartTemplates.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps pack defaults: EUR, de-DE, fiscal year January to December', () => {
    const pack = createGermanyPack();
    expect(pack.locale.currency).toEqual({ code: 'EUR', minorUnits: 2 });
    expect(pack.locale.languages[0]).toBe('de-DE');
    expect(pack.calendars.fiscalYear.startMonth).toBe(1);
    expect(pack.calendars.fiscalYear.startDay).toBe(1);
  });

  describe('tax codes', () => {
    const ratesByCode = new Map(DE_VAT_RATES.map((r) => [r.code, r]));

    it('has unique codes and pins the UStVA form year', () => {
      expect(new Set(DE_TAX_CODES.map((c) => c.code)).size).toBe(DE_TAX_CODES.length);
      expect(DE_USTVA_FORM_YEAR).toBeGreaterThanOrEqual(2025);
    });

    it('maps every referenced account to an existing SKR03 account of the right type', () => {
      for (const c of DE_TAX_CODES) {
        const base = byCode.get(c.accounts.base);
        expect(base).toBeDefined();
        if (c.direction === 'output' || c.direction === 'reverse_charge_supplier') expect(base?.accountType).toBe('REVENUE');
        else expect(base?.accountType).toBe('EXPENSE');
        if (c.accounts.outputTax) expect(byCode.get(c.accounts.outputTax)?.accountType).toBe('LIABILITY');
        if (c.accounts.inputTax) expect(byCode.get(c.accounts.inputTax)?.accountType).toBe('ASSET');
      }
    });

    it('requires the tax accounts each direction needs', () => {
      for (const c of DE_TAX_CODES) {
        if (c.direction === 'output') expect(c.rate === '0.00' || c.accounts.outputTax !== undefined).toBe(true);
        if (c.direction === 'input') expect(c.accounts.inputTax).toBeDefined();
        if (c.direction === 'intra_eu_acquisition' || c.direction === 'reverse_charge_recipient') {
          expect(c.accounts.outputTax).toBeDefined();
          expect(c.accounts.inputTax).toBeDefined();
        }
      }
    });

    it('has VAT rates equal to the statutory rows (19, 7, 0)', () => {
      for (const c of DE_TAX_CODES) {
        if (c.rateRef === null) {
          expect(c.rate).toBe('0.00');
          continue;
        }
        const row = ratesByCode.get(c.rateRef);
        expect(row).toBeDefined();
        expect(c.rate).toBe(row?.rate);
      }
      const rateOf = (code: string) => DE_TAX_CODES.find((c) => c.code === code)?.rate;
      expect(rateOf('DE_UST_19')).toBe('0.19');
      expect(rateOf('DE_UST_7')).toBe('0.07');
      expect(rateOf('DE_UST_0_IG_LIEFERUNG')).toBe('0.00');
      expect(rateOf('DE_13B_EMPFAENGER_19')).toBe('0.19');
    });

    it('maps the core Kennzahlen (81, 86, 41, 43, 89, 66, 61, 60)', () => {
      const kz = (code: string) => DE_TAX_CODES.find((c) => c.code === code)?.kennzahlen;
      expect(kz('DE_UST_19')?.base).toBe('81');
      expect(kz('DE_UST_7')?.base).toBe('86');
      expect(kz('DE_UST_0_IG_LIEFERUNG')?.base).toBe('41');
      expect(kz('DE_UST_0_AUSFUHR')?.base).toBe('43');
      expect(kz('DE_VST_19')?.inputTax).toBe('66');
      expect(kz('DE_IG_ERWERB_19')?.base).toBe('89');
      expect(kz('DE_IG_ERWERB_19')?.inputTax).toBe('61');
      expect(kz('DE_13B_LEISTENDER_0')?.base).toBe('60');
    });

    it('keeps the reverse charge direction split and flags unconfirmed codes with a TODO', () => {
      const dirs = new Set(DE_TAX_CODES.map((c) => c.direction));
      expect(dirs.has('reverse_charge_recipient')).toBe(true);
      expect(dirs.has('reverse_charge_supplier')).toBe(true);
      for (const c of DE_TAX_CODES) {
        if (!c.verified) expect(c.todo).toBeTruthy();
        for (const kzNum of Object.values(c.kennzahlen)) expect(kzNum).toMatch(/^\d{2,3}$/);
      }
      for (const a of DE_SKR03_ACCOUNTS) expect(typeof a.verified).toBe('boolean');
    });
  });
});
