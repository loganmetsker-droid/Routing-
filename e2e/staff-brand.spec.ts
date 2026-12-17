import { expect, test } from '@playwright/test';

const staffUrl = process.env.PLAYWRIGHT_STAFF_BASE_URL;
test.skip(!staffUrl, 'Run against the separate local staff bundle.');
test.use({ baseURL: staffUrl || 'http://127.0.0.1:5192' });

test('staff sign-in presents the approved artwork without exposing company data', async ({ page }, info) => {
  const origin = new URL(staffUrl!);
  expect(['localhost', '127.0.0.1']).toContain(origin.hostname);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
  const mark = page.getByRole('img', { name: 'Trovan', exact: true });
  await expect(mark).toHaveAttribute('src', '/brand/assets/trovan-half-script.png');
  await expect.poll(() => mark.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(778);
  await expect(page.getByRole('navigation', { name: 'Company operations' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('staff-sign-in-mobile.png') });
});
