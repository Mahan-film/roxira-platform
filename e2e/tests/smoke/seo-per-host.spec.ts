import { expect, test } from '@playwright/test';

type HostSeoMatrix = {
  host: 'roxira.ir' | 'roxira.net' | 'ghazihoushmand.ir';
  origin: string;
  lang: 'fa' | 'en';
  dir: 'rtl' | 'ltr';
  routes: string[];
};

const HOST_SEO_MATRICES: HostSeoMatrix[] = [
  {
    host: 'roxira.ir',
    origin: 'https://roxira.ir',
    lang: 'fa',
    dir: 'rtl',
    routes: ['/', '/contact', '/privacy', '/terms'],
  },
  {
    host: 'roxira.net',
    origin: 'https://roxira.net',
    lang: 'en',
    dir: 'ltr',
    routes: ['/en'],
  },
  {
    host: 'ghazihoushmand.ir',
    origin: 'https://ghazihoushmand.ir',
    lang: 'fa',
    dir: 'rtl',
    routes: ['/about', '/services', '/plans', '/privacy', '/terms'],
  },
];

const ALL_HOSTS = ['roxira.ir', 'roxira.net', 'ghazihoushmand.ir'] as const;

for (const matrix of HOST_SEO_MATRICES) {
  test.describe(`SEO contracts · ${matrix.host}`, () => {
    test(`${matrix.host}/robots.txt declares own sitemap, disallows /app & /admin, allows Googlebot`, async ({
      request,
      baseURL,
    }) => {
      const origin = baseURL ?? 'http://127.0.0.1:3001';
      const res = await request.get(`${origin}/robots.txt`, {
        headers: { Host: matrix.host },
      });
      expect(res.status()).toBe(200);
      const body = await res.text();

      expect(body).toContain(`Sitemap: ${matrix.origin}/sitemap`);
      for (const other of ALL_HOSTS) {
        if (other !== matrix.host) {
          expect(body).not.toContain(`Sitemap: https://${other}`);
        }
      }
      expect(body).toContain('Disallow: /app');
      expect(body).toContain('Disallow: /en/app');
      expect(body).toContain('Disallow: /admin');
      expect(body).toContain('User-Agent: Googlebot');
    });

    test(`${matrix.host}/sitemap/0.xml lists only own-origin URLs, no /app, valid lastmod`, async ({
      request,
      baseURL,
    }) => {
      const origin = baseURL ?? 'http://127.0.0.1:3001';
      const res = await request.get(`${origin}/sitemap/0.xml`, {
        headers: { Host: matrix.host },
      });
      expect(res.status()).toBe(200);
      const xml = await res.text();

      const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      expect(locs.length, `${matrix.host} sitemap/0.xml has no <loc> entries`).toBeGreaterThan(0);
      expect(new Set(locs).size, `${matrix.host} sitemap/0.xml has duplicate URLs`).toBe(
        locs.length,
      );
      for (const loc of locs) {
        expect(loc.startsWith(matrix.origin), `unexpected origin in ${loc}`).toBe(true);
        expect(loc).not.toContain('/app/');
        expect(loc.endsWith('/app')).toBe(false);
      }

      const lastmods = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
      expect(lastmods.length).toBeGreaterThan(0);
      for (const lm of lastmods) {
        expect(Number.isNaN(Date.parse(lm)), `invalid lastmod: ${lm}`).toBe(false);
      }
    });

    for (const route of matrix.routes) {
      test(`${matrix.host}${route} renders single title, description, canonical, og:title, og:image, lang/dir`, async ({
        browser,
        baseURL,
      }) => {
        const origin = baseURL ?? 'http://127.0.0.1:3001';
        const originHost = new URL(origin).host;
        const context = await browser.newContext();
        const page = await context.newPage();

        await page.route('**/*', async (r) => {
          const req = r.request();
          const url = new URL(req.url());
          if (url.host === originHost && req.resourceType() === 'document') {
            const resp = await r.fetch({
              headers: { ...req.headers(), host: matrix.host },
            });
            await r.fulfill({ response: resp });
            return;
          }
          await r.continue();
        });

        try {
          const response = await page.goto(`${origin}${route}`, {
            waitUntil: 'domcontentloaded',
            timeout: 30_000,
          });
          expect(response).not.toBeNull();
          expect(response!.status()).toBeLessThan(400);

          const seo = await page.evaluate(() => {
            const q = (sel: string) => document.head.querySelector(sel)?.getAttribute('content') ?? '';
            const href = (sel: string) => document.head.querySelector(sel)?.getAttribute('href') ?? '';
            return {
              titleCount: document.head.querySelectorAll('title').length,
              title: document.title.trim(),
              description: q('meta[name="description"]').trim(),
              canonical: href('link[rel="canonical"]').trim(),
              ogTitle: q('meta[property="og:title"]').trim(),
              ogImage: q('meta[property="og:image"]').trim(),
              lang: document.documentElement.getAttribute('lang') ?? '',
              dir: document.documentElement.getAttribute('dir') ?? '',
              hreflangEn: href('link[rel="alternate"][hreflang="en"]').trim(),
              hreflangFa: href('link[rel="alternate"][hreflang="fa"]').trim(),
              hreflangXDefault: href('link[rel="alternate"][hreflang="x-default"]').trim(),
            };
          });

          expect(seo.titleCount, `${matrix.host}${route} head > title count`).toBe(1);
          expect(seo.title.length, `${matrix.host}${route} empty title`).toBeGreaterThan(0);
          expect(seo.description.length, `${matrix.host}${route} missing description`).toBeGreaterThan(0);
          expect(seo.canonical, `${matrix.host}${route} missing canonical`).toContain(matrix.origin);
          expect(seo.ogTitle.length, `${matrix.host}${route} missing og:title`).toBeGreaterThan(0);
          expect(seo.ogImage.length, `${matrix.host}${route} missing og:image`).toBeGreaterThan(0);
          expect(seo.lang).toBe(matrix.lang);
          expect(seo.dir).toBe(matrix.dir);

          if (route === '/en' || (matrix.host === 'roxira.ir' && route === '/')) {
            expect(seo.hreflangEn).toContain('https://roxira.net/en');
            expect(seo.hreflangFa).toContain('https://roxira.ir');
            expect(seo.hreflangXDefault).toContain('https://roxira.net/en');
          }
        } finally {
          await context.close();
        }
      });
    }
  });
}
