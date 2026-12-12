import { expect, test, type Page } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'The separate staff build preview URL is required.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

const tabs = ['Overview', 'Organizations', 'Website requests', 'Email delivery'] as const;
const envelope = (data: unknown) => ({ data, meta: {}, error: null });

test.beforeEach(async ({ page, baseURL }) => {
  const staffOrigin = new URL(baseURL!).origin;
  await page.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== 'GET') return route.abort();
    switch (url.pathname) {
      case '/api/staff/organizations':
        return route.fulfill({ json: envelope({ organizations: [], nextCursor: null }) });
      case '/api/marketing-leads':
        return route.fulfill({ json: envelope({ leads: [] }) });
      case '/api/marketing-leads/postmark/bounces':
        return route.fulfill({ json: envelope({ bounces: [] }) });
      case '/api/staff/revenue/overview':
        return route.fulfill({ status: 503, json: { message: 'Synthetic overview unavailable' } });
      default:
        return url.origin === staffOrigin && !url.pathname.startsWith('/api/')
          ? route.continue() : route.abort();
    }
  });
  await page.addInitScript(() => localStorage.setItem('authToken', 'synthetic-staff-browser-token'));
});

const navigation = (page: Page) => page.getByRole('navigation', { name: 'Company operations' });

async function expectCurrent(page: Page, name: typeof tabs[number]) {
  const nav = navigation(page);
  const active = nav.getByRole('button', { name, exact: true });
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(active).toHaveAttribute('aria-current', 'page');
  for (const label of tabs) {
    await expect(nav.getByRole('button', { name: label, exact: true })).toHaveCSS(
      'border-bottom-color', label === name ? 'rgb(40, 104, 71)' : 'rgba(0, 0, 0, 0)',
    );
  }
}

for (const width of [320, 390, 898, 1536]) {
  test('staff tabs fit and stay keyboard-operable at ' + width + 'px', async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const nav = navigation(page);
    await expect(nav.getByRole('button')).toHaveText([...tabs]);
    expect(await nav.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
    const area = await nav.boundingBox();
    expect(area).not.toBeNull();
    for (const name of tabs) {
      const bounds = await nav.getByRole('button', { name, exact: true }).boundingBox();
      expect(bounds, name).not.toBeNull();
      expect(bounds!.x, name).toBeGreaterThanOrEqual(area!.x);
      expect(bounds!.x + bounds!.width, name).toBeLessThanOrEqual(Math.min(width, area!.x + area!.width));
      expect(bounds!.height, name).toBeGreaterThanOrEqual(44);
      expect(bounds!.width, name).toBeGreaterThanOrEqual(44);
    }
    await expectCurrent(page, 'Organizations');
    const overview = nav.getByRole('button', { name: 'Overview', exact: true });
    await overview.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('region', { name: 'Company revenue overview' })).toBeVisible();
    for (const name of tabs.slice(1)) {
      const tab = nav.getByRole('button', { name, exact: true });
      await page.keyboard.press('Tab');
      await expect(tab).toBeFocused();
      await expect(tab).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Enter');
      await expectCurrent(page, name);
    }
    await expect(page.getByRole('region', { name: 'Email delivery' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.locator('main').click({ position: { x: 5, y: 5 } });
    await page.screenshot({ path: testInfo.outputPath('staff-email-' + width + '.png') });
  });
}

test.describe('staff navigation on touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('opens Email delivery and returns to Website requests by tapping', async ({ page }) => {
    await page.goto('/');
    for (const name of ['Email delivery', 'Website requests'] as const) {
      await navigation(page).getByRole('button', { name, exact: true }).tap();
      await expectCurrent(page, name);
      await expect(page.getByRole('region', { name, exact: true })).toBeVisible();
    }
  });
});
