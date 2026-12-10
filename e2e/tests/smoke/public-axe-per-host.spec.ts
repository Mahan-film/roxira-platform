import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

type HostMatrix = {
  host: string;
  dir: 'rtl' | 'ltr';
  lang: 'fa' | 'en';
  routes: string[];
};

const HOST_MATRICES: HostMatrix[] = [
  {
    host: 'roxira.ir',
    dir: 'rtl',
    lang: 'fa',
    routes: ['/', '/contact', '/privacy', '/terms', '/security'],
  },
  {
    host: 'roxira.net',
    dir: 'ltr',
    lang: 'en',
    routes: ['/', '/en'],
  },
  {
    host: 'ghazihoushmand.ir',
    dir: 'rtl',
    lang: 'fa',
    routes: [
      '/',
      '/about',
      '/contact',
      '/services',
      '/technology',
      '/plans',
      '/security',
      '/privacy',
      '/terms',
      '/guides',
      '/laws',
    ],
  },
];

for (const matrix of HOST_MATRICES) {
  test.describe(`Public axe & dir/lang · ${matrix.host} (${matrix.dir})`, () => {
    for (const route of matrix.routes) {
      test(`${matrix.host}${route} has zero serious/critical axe violations`, async ({
        browser,
        baseURL,
      }) => {
        const origin = baseURL ?? 'http://127.0.0.1:3001';
        const originHost = new URL(origin).host;
        const context = await browser.newContext();
        const page = await context.newPage();

        await page.route('**/*', async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.host === originHost && req.resourceType() === 'document') {
            const headers = { ...req.headers(), host: matrix.host };
            const resp = await route.fetch({ headers });
            await route.fulfill({ response: resp });
            return;
          }
          await route.continue();
        });

        try {
          const response = await page.goto(`${origin}${route}`, {
            waitUntil: 'domcontentloaded',
            timeout: 30_000,
          });
          expect(response, `${matrix.host}${route} returned null response`).not.toBeNull();
          expect(
            response!.status(),
            `${matrix.host}${route} returned HTTP ${response!.status()}`,
          ).toBeLessThan(500);

          await page.waitForSelector('main, [role="main"], h1', { timeout: 15_000 });

          const htmlDir = await page.locator('html').getAttribute('dir');
          const htmlLang = await page.locator('html').getAttribute('lang');
          expect(htmlDir, `${matrix.host}${route} <html dir>`).toBe(matrix.dir);
          expect(htmlLang, `${matrix.host}${route} <html lang>`).toBe(matrix.lang);

          const results = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa'])
            .analyze();

          const blocking = results.violations.filter(
            (v) => v.impact === 'critical' || v.impact === 'serious',
          );
          expect(
            blocking,
            `${matrix.host}${route} serious/critical axe violations:\n${blocking
              .map((v) => `- [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} nodes)`)
              .join('\n')}`,
          ).toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  });
}
