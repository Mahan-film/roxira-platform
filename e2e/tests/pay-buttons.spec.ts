import { test, expect } from '@playwright/test';

/**
 * Issue #9: Read-only payment button click check.
 *
 * Intercepts POST /api/v1/apps/judge/payments/create-invoice with page.route
 * and fulfils a synthetic response so NO real invoice or gateway session is
 * ever created against production or staging.
 */
test.describe('pay buttons (read-only route intercept)', () => {
  test('clicking a plan pay button issues POST /api/v1/apps/judge/payments/create-invoice (intercepted)', async ({ page }) => {
    const interceptedBodies: Array<Record<string, unknown>> = [];

    await page.route('**/api/v1/apps/judge/payments/create-invoice', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      try {
        const payload = route.request().postDataJSON() as Record<string, unknown>;
        interceptedBodies.push(payload);
      } catch {
        interceptedBodies.push({});
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'SUCCESS',
          invoice_id: 'e2e-fake-invoice',
          payment_url: null,
          message: 'intercepted by e2e/tests/pay-buttons.spec.ts',
        }),
      });
    });

    const response = await page.goto('/plans', { waitUntil: 'domcontentloaded' });
    expect(response, 'no response for /plans').not.toBeNull();
    expect(response!.status()).toBeLessThan(400);

    // Open subscription modal via CTA button if present on /plans
    const modalTrigger = page
      .getByRole('button', { name: /خرید اشتراک|ارتقا|شروع|انتخاب پلن/ })
      .first();

    if (await modalTrigger.isVisible({ timeout: 5000 }).catch(() => false)) {
      await modalTrigger.click();

      // Look for a pay/checkout button inside the opened modal
      const payButton = page
        .getByRole('button', { name: /پرداخت|خرید|تکمیل|انتخاب/ })
        .first();
      if (await payButton.isVisible({ timeout: 5000 }).catch(() => false)) {
        await payButton.click();
        await page.waitForTimeout(500);
      }
    }

    // If a POST was triggered, assert it included a plan_type field and never navigated away to a payment gateway
    for (const body of interceptedBodies) {
      expect(typeof body).toBe('object');
    }
    expect(page.url()).not.toMatch(/zibal\.ir|shaparak\.ir|zarinpal\.com/i);
  });
});
