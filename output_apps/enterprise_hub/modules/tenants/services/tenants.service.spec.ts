import 'reflect-metadata';
import { CountryPackRegistry } from '../../country_packs/country-pack.registry';
import { createIranPack } from '../../country_packs/ir/ir.pack';
import { createMalaysiaPack } from '../../country_packs/my/my.pack';
import { TenantsService } from './tenants.service';

interface Mocks {
  tenantsRepository: {
    findById: jest.Mock;
    create: jest.Mock;
    updateSettings: jest.Mock;
    updateDefaultVatRate: jest.Mock;
  };
}

const createService = () => {
  const mocks: Mocks = {
    tenantsRepository: {
      findById: jest.fn(),
      create: jest.fn(),
      updateSettings: jest.fn(),
      updateDefaultVatRate: jest.fn(),
    },
  };

  const registry = new CountryPackRegistry('IR');
  registry.register(
    createIranPack({
      statutory: {
        findForYear: jest.fn().mockResolvedValue([]),
        findLatest: jest.fn().mockResolvedValue(null),
      } as never,
    }),
  );
  registry.register(createMalaysiaPack());

  const service = new TenantsService(mocks.tenantsRepository as never, registry);

  return { service, mocks };
};

describe('TenantsService', () => {
  it('resolves the current tenant from the JWT tenant id', async () => {
    const { service, mocks } = createService();
    const tenant = { id: 'tenant-1', name: 'Acme', slug: 'acme-1' };
    mocks.tenantsRepository.findById.mockResolvedValue(tenant);

    await expect(service.findMyTenant('tenant-1')).resolves.toBe(tenant);
  });

  it('updates localisation settings including uppercase country and book currency', async () => {
    const { service, mocks } = createService();
    const updated = {
      id: 'tenant-1',
      name: 'Acme',
      countryCode: 'IR',
      bookCurrencyCode: 'IRR',
      defaultCalendar: 'jalali',
      timezone: 'Asia/Tehran',
      locale: 'fa-IR',
      fiscalYearStartMonth: 1,
    };
    mocks.tenantsRepository.findById.mockResolvedValue({ id: 'tenant-1', countryCode: 'IR', bookCurrencyCode: 'IRR' });
    mocks.tenantsRepository.updateSettings.mockResolvedValue(updated);

    const res = await service.updateSettings('tenant-1', {
      countryCode: 'ir',
      bookCurrencyCode: 'irr',
      defaultCalendar: 'jalali',
      timezone: 'Asia/Tehran',
      locale: 'fa-IR',
      fiscalYearStartMonth: 1,
    });

    expect(mocks.tenantsRepository.updateSettings).toHaveBeenCalledWith('tenant-1', {
      countryCode: 'IR',
      bookCurrencyCode: 'IRR',
      defaultCalendar: 'jalali',
      timezone: 'Asia/Tehran',
      locale: 'fa-IR',
      fiscalYearStartMonth: 1,
    });
    expect(res).toBe(updated);
  });

  it('throws NotFoundException when tenant to update does not exist', async () => {
    const { service, mocks } = createService();
    mocks.tenantsRepository.updateSettings.mockResolvedValue(null);

    await expect(
      service.updateSettings('missing', { countryCode: 'IR' }),
    ).rejects.toThrow('سازمانی برای حساب شما یافت نشد.');
  });

  describe('buildSlug', () => {
    const slugOf = (name: string): string => {
      const { service } = createService();
      return (service as unknown as { buildSlug(n: string): string }).buildSlug(name);
    };

    it('trims dashes and falls back to "org" for non-latin names', () => {
      expect(slugOf('  --Acme  Co!! ')).toMatch(/^acme-co-[0-9a-f]+$/);
      expect(slugOf('شرکت نمونه')).toMatch(/^org-[0-9a-f]+$/);
    });

    it('stays fast on a long adversarial name', () => {
      const started = Date.now();
      const slug = slugOf(`${'-'.repeat(200_000)}a${'- '.repeat(200_000)}`);
      expect(slug).toMatch(/^a-[0-9a-f]+$/);
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });
});
