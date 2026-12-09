import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

const originalLockup = '/brand/assets/trovan-primary-lockup-crop.png';
const liveMask = '/brand/assets/trovan-logo-background-mask.svg';
const liveMaskSha = 'e5e6e8dfb8a577ba0425308afd8e57b47cd53fa6ca53f69bd57b1b1af584449e';

// This suite is a local review only. Prevent a mistaken live submission or
// cross-origin provider request even when someone sets the base URL incorrectly.
test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL || '');
  expect(origin.protocol).toBe('http:');
  expect(origin.hostname).toBe('127.0.0.1');
  await page.route('**/*', async (route) => {
    const request = route.request();
    if (request.method() === 'GET' && new URL(request.url()).origin === origin.origin) {
      return route.fallback();
    }
    return route.abort();
  });
});

for (const width of [390, 898, 1536]) {
  test(`keeps the original mask and both public lockups at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const logos = page.locator('img[alt="Trovan — Intelligent routes. Delivered."]');
    await expect(logos).toHaveCount(2);
    for (const logo of await logos.all()) {
      await expect(logo).toHaveAttribute('src', originalLockup);
      const computed = await logo.evaluate((image) => {
        const style = window.getComputedStyle(image);
        return { image: style.getPropertyValue('mask-image'), size: style.maskSize, repeat: style.maskRepeat, mode: style.maskMode };
      });
      expect(computed.image).toContain(liveMask);
      expect(computed.size).toBe('100% 100%');
      expect(computed.repeat).toBe('no-repeat');
      expect(computed.mode).toBe('alpha');
    }
    const mask = await page.request.get(liveMask, { maxRedirects: 0 });
    expect(mask.ok()).toBe(true);
    expect(mask.headers()['content-type']).toContain('image/svg+xml');
    expect(createHash('sha256').update(await mask.body()).digest('hex')).toBe(liveMaskSha);
    await logos.first().screenshot({ path: testInfo.outputPath('original-masked-lockup.png') });
  });
}

test('keeps current homepage, footer and support wording without changing the link destination', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Discuss a pilot' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Operator scenarios', exact: true })).toHaveAttribute('href', '/testimonials');
  await page.goto('/resources');
  await expect(page.getByText('Login help, implementation questions, security review, and account-access paths.', { exact: true })).toBeVisible();
  await page.goto('/support');
  await expect(page.getByText('Route your question to access support, implementation, sales, or security review.', { exact: true })).toBeVisible();
  await expect(page.getByText(/without a fake ticket system/)).toHaveCount(0);
});

test('production form rejects generic API acceptance without a Worker receipt', async ({ page, baseURL }) => {
  const productionOrigin = process.env.PLAYWRIGHT_EXPECT_PUBLIC_LEAD_ORIGIN;
  test.skip(!productionOrigin, 'The release PR production-bundle step runs this case with the Worker intake contract.');
  expect(productionOrigin).toBe(new URL(baseURL || '').origin);

  let postCount = 0;
  await page.route('**/api/marketing-leads', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    expect(new URL(route.request().url()).origin).toBe(productionOrigin);
    postCount += 1;
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /^Book demo$/i }).first().click();
  const form = page.getByRole('dialog', { name: /Talk to Trovan/i });
  await form.getByRole('textbox', { name: /^Name\b/ }).fill('Synthetic Operator');
  await form.getByLabel(/Work email/).fill('operator@example.test');
  await form.getByLabel(/Company/).fill('Fixture Fleet');
  await form.getByRole('combobox', { name: /Fleet size/i }).click();
  await page.getByRole('option', { name: '16–35', exact: true }).click();
  await form.getByRole('button', { name: /^Send request$/i }).click();
  await expect(form.getByRole('alert').filter({ hasText: /could not confirm whether your request arrived/i })).toBeVisible();
  await expect(form.getByTestId('request-success')).toHaveCount(0);
  await expect(form.getByLabel(/Work email/)).toHaveValue('operator@example.test');
  await expect(form.getByRole('link', { name: /Email instead/i })).toBeVisible();
  expect(postCount).toBe(1);
});
