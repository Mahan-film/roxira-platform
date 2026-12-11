import { expect, test } from '@playwright/test';

type HostRoutes = {
  host: string;
  routes: string[];
};

const PUBLIC_HOST_ROUTES: HostRoutes[] = [
  { host: 'roxira.ir', routes: ['/', '/contact', '/privacy', '/terms', '/security'] },
  { host: 'roxira.net', routes: ['/', '/en'] },
  {
    host: 'ghazihoushmand.ir',
    routes: ['/about', '/services', '/plans', '/privacy', '/terms'],
  },
];

for (const { host, routes } of PUBLIC_HOST_ROUTES) {
  for (const route of routes) {
    test(`CSP nonce header & zero violations · ${host}${route}`, async ({
      browser,
      baseURL,
    }) => {
      const origin = baseURL ?? 'http://127.0.0.1:3001';
      const originHost = new URL(origin).host;
      const context = await browser.newContext();
      const page = await context.newPage();

      const cspViolations: string[] = [];
      page.on('console', (msg) => {
        const text = msg.text();
        if (/Content[- ]Security[- ]Policy/i.test(text)) {
          cspViolations.push(text);
        }
      });

      await page.route('**/*', async (r) => {
        const req = r.request();
        const url = new URL(req.url());
        if (url.host === originHost && req.resourceType() === 'document') {
          const resp = await r.fetch({
            headers: { ...req.headers(), host },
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
        expect(response, `${host}${route} returned null`).not.toBeNull();
        expect(response!.status()).toBeLessThan(500);

        const headers = response!.headers();
        const csp =
          headers['content-security-policy'] ??
          headers['content-security-policy-report-only'] ??
          '';
        expect(csp, `${host}${route} missing CSP header`).toBeTruthy();

        const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/i);
        expect(scriptSrcMatch, `${host}${route} missing script-src`).not.toBeNull();
        const scriptSrc = scriptSrcMatch![1];
        expect(scriptSrc).not.toContain("'unsafe-inline'");
        const nonceMatch = scriptSrc.match(/'nonce-([^']+)'/);
        expect(nonceMatch, `${host}${route} missing script-src nonce`).not.toBeNull();
        expect(scriptSrc).toContain("'strict-dynamic'");

        const expectedNonce = nonceMatch![1];
        const scriptNonces = await page.locator('script').evaluateAll((els) =>
          els
            .filter((el) => !el.getAttribute('src'))
            .map((el) => ({
              type: el.getAttribute('type') ?? 'text/javascript',
              nonce: (el as HTMLScriptElement).nonce || el.getAttribute('nonce') || '',
            })),
        );
        for (const s of scriptNonces) {
          if (s.type === 'application/ld+json' || s.type === 'text/javascript') {
            expect(s.nonce, `inline script (${s.type}) missing matching nonce`).toBe(
              expectedNonce,
            );
          }
        }

        expect(cspViolations, `${host}${route} CSP console violations`).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
}
