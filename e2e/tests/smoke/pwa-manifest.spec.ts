import { expect, test } from '@playwright/test';

const BRAND_CASES = [
  {
    host: 'roxira.ir',
    expectedName: 'روکسیرا',
    expectedStartUrl: '/app?source=pwa',
    expectedIconPrefix: '/icons/roxira-',
    forbiddenIconPrefix: '/icons/ghazi-',
  },
  {
    host: 'roxira.net',
    expectedName: 'Roxira',
    expectedStartUrl: '/en/app?source=pwa',
    expectedIconPrefix: '/icons/roxira-',
    forbiddenIconPrefix: '/icons/ghazi-',
  },
  {
    host: 'ghazihoushmand.ir',
    expectedName: 'قاضی هوشمند',
    expectedStartUrl: '/chat?source=pwa',
    expectedIconPrefix: '/icons/ghazi-',
    forbiddenIconPrefix: '/icons/roxira-',
  },
] as const;

test.describe('installable PWA manifests and metadata across all three brands', () => {
  for (const brand of BRAND_CASES) {
    test(`${brand.host} serves a valid brand-isolated manifest.webmanifest and PNG icons`, async ({
      request,
    }) => {
      const res = await request.get('/manifest.webmanifest', {
        headers: { host: brand.host },
      });
      expect(res.ok()).toBeTruthy();

      const manifest = (await res.json()) as {
        name: string;
        short_name: string;
        start_url: string;
        display: string;
        icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
      };

      expect(manifest.name).toBe(brand.expectedName);
      expect(manifest.short_name).toBe(brand.expectedName);
      expect(manifest.start_url).toBe(brand.expectedStartUrl);
      expect(manifest.display).toBe('standalone');

      const sizes = manifest.icons.map((i) => i.sizes);
      expect(sizes).toContain('192x192');
      expect(sizes).toContain('512x512');
      expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBeTruthy();

      for (const icon of manifest.icons) {
        expect(icon.src.startsWith(brand.expectedIconPrefix)).toBeTruthy();
        expect(icon.src.startsWith(brand.forbiddenIconPrefix)).toBeFalsy();
        const iconRes = await request.get(icon.src);
        expect(iconRes.ok()).toBeTruthy();
      }
    });
  }

  test('renders mobile-ready apple-touch-icon and no horizontal overflow at 375px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');

    const appleIcon = page.locator('head link[rel="apple-touch-icon"]');
    await expect(appleIcon).toHaveCount(1);
    const appleHref = await appleIcon.getAttribute('href');
    expect(appleHref).toMatch(/^\/icons\/(ghazi|roxira)-180\.png$/);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
