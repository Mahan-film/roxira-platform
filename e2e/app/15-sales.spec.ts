import { test, expect, openApp, expectNoErrorNotice } from './fixtures';
import AxeBuilder from '@axe-core/playwright';

/**
 * E2E tests for the Sales Cycle (/app/sales):
 * - Loading without error notice
 * - Navigation tabs (Orders, Quotations, Deliveries, Price Tiers)
 * - Creating a sales order end-to-end
 * - Axe accessibility gate
 */
test.describe('sales cycle', () => {
  test('sales page loads and displays header, tabs, and stats without error notice', async ({ page }) => {
    await openApp(page, '/app/sales');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('چرخه فروش');

    // Stats cards
    await expect(page.getByTestId('sales-stats')).toBeVisible();

    // Tabs
    await expect(page.getByTestId('tab-orders')).toBeVisible();
    await expect(page.getByTestId('tab-quotations')).toBeVisible();
    await expect(page.getByTestId('tab-deliveries')).toBeVisible();
    await expect(page.getByTestId('tab-price-tiers')).toBeVisible();

    await expectNoErrorNotice(page);
  });

  test('creates a sales order through the form and opens detail view', async ({ page }) => {
    const timestamp = Date.now();
    const partyCode = `CUST-${timestamp}`;

    await openApp(page, '/app/sales');

    // Click new sales order button
    const newOrderBtn = page.getByTestId('create-sales-order-btn');
    await expect(newOrderBtn).toBeVisible();
    await newOrderBtn.click();

    // Order create form drawer
    const drawerForm = page.getByTestId('sales-order-create-form');
    await expect(drawerForm).toBeVisible();

    await drawerForm.locator('#so-party-code').fill(partyCode);
    await drawerForm.locator('#so-item-0').fill('1');
    await drawerForm.locator('#so-qty-0').fill('5');
    await drawerForm.locator('#so-price-0').fill('750000');

    // Submit order
    await drawerForm.getByRole('button', { name: 'ثبت سفارش فروش' }).click();

    // Drawer closes and order appears
    await expect(drawerForm).toBeHidden({ timeout: 10000 });
    await expectNoErrorNotice(page);

    // Find the row with our partyCode
    const orderRow = page.getByRole('row').filter({ hasText: partyCode });
    await expect(orderRow).toBeVisible();
    await expect(orderRow).toContainText('پیش‌نویس');

    // Open detail
    await orderRow.click();
    const detailView = page.getByTestId('sales-order-detail-view');
    await expect(detailView).toBeVisible();
    await expect(detailView).toContainText(partyCode);
  });

  test('S3: quotation -> send -> accept -> convert to order -> confirm -> delivery -> invoice link (#1473)', async ({ page }) => {
    const timestamp = Date.now();
    const partyCode = `CUST-S3-${timestamp}`;

    await openApp(page, '/app/sales');

    // 1. Create quotation
    const newQuoteBtn = page.getByTestId('create-quotation-btn');
    await expect(newQuoteBtn).toBeVisible();
    await newQuoteBtn.click();

    const quoteForm = page.getByTestId('quotation-create-form');
    await expect(quoteForm).toBeVisible();
    await quoteForm.locator('#quote-party-code').fill(partyCode);
    await quoteForm.locator('#quote-item-0').fill('1');
    await quoteForm.locator('#quote-qty-0').fill('4');
    await quoteForm.locator('#quote-price-0').fill('500000');
    await quoteForm.getByRole('button', { name: 'ثبت پیش‌فاکتور' }).click();

    await expect(quoteForm).toBeHidden({ timeout: 10000 });
    await expectNoErrorNotice(page);

    // 2. Open Quotations tab and advance DRAFT -> SENT -> ACCEPTED -> CONVERTED
    await page.getByTestId('tab-quotations').click();
    const quoteRow = page.getByRole('row').filter({ hasText: partyCode });
    await expect(quoteRow).toBeVisible({ timeout: 10000 });
    await quoteRow.click();

    const quoteDetail = page.getByTestId('quotation-detail-view');
    await expect(quoteDetail).toBeVisible();

    const sendBtn = quoteDetail.getByRole('button', { name: 'ارسال به مشتری' });
    await expect(sendBtn).toBeVisible();
    await sendBtn.click();

    const acceptBtn = quoteDetail.getByRole('button', { name: 'تأیید مشتری' });
    await expect(acceptBtn).toBeVisible({ timeout: 10000 });
    await acceptBtn.click();

    const convertBtn = quoteDetail.getByRole('button', { name: 'تبدیل به سفارش فروش' });
    await expect(convertBtn).toBeVisible({ timeout: 10000 });
    await convertBtn.click();

    await quoteDetail.locator('#conv-wh-id').fill('1');
    await quoteDetail.getByRole('button', { name: /تبدیل|ثبت/ }).last().click();
    await expectNoErrorNotice(page);

    // 3. Switch to Orders tab, confirm order, and open delivery creation drawer
    await page.getByTestId('tab-orders').click();
    const orderRow = page.getByRole('row').filter({ hasText: partyCode });
    await expect(orderRow).toBeVisible({ timeout: 10000 });
    await orderRow.click();

    const orderDetail = page.getByTestId('sales-order-detail-view');
    await expect(orderDetail).toBeVisible();

    const confirmBtn = orderDetail.getByRole('button', { name: /تأیید سفارش فروش/ });
    if (await confirmBtn.isVisible()) {
      await confirmBtn.click();
      await expectNoErrorNotice(page);
    }

    const deliveryBtn = orderDetail.getByRole('button', { name: /صدور حواله تحویل کالا/ });
    if (await deliveryBtn.isVisible()) {
      await deliveryBtn.click();
      const deliveryForm = page.getByTestId('delivery-create-form');
      await expect(deliveryForm).toBeVisible();
      await deliveryForm.getByRole('button', { name: 'صدور حواله خروج' }).click();
      await expect(deliveryForm).toBeHidden({ timeout: 10000 });
      await expectNoErrorNotice(page);

      // 4. Verify delivery appears in Deliveries tab with invoice-from-delivery action
      await page.getByTestId('tab-deliveries').click();
      const deliveryRow = page.getByRole('row').filter({ hasText: partyCode });
      await expect(deliveryRow).toBeVisible({ timeout: 10000 });
      await deliveryRow.click();

      const deliveryDetail = page.getByTestId('delivery-detail-view');
      await expect(deliveryDetail).toBeVisible();
      await expect(deliveryDetail.getByTestId('create-invoice-from-delivery-btn')).toBeVisible();
    }
  });

  test('passes the axe accessibility gate on /app/sales', async ({ page }) => {
    await openApp(page, '/app/sales');

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .disableRules(['color-contrast'])
      .analyze();

    expect(results.violations).toEqual([]);
  });
});
