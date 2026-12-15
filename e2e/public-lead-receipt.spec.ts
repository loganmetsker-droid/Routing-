import { expect, test } from '@playwright/test';

test('lead form requires a valid intake receipt and retains input on retry', async ({ page }) => {
  test.setTimeout(30_000);
  const attempts: string[] = [];
  const keys: Array<string | undefined> = [];
  const productionOrigin = process.env.PLAYWRIGHT_EXPECT_PUBLIC_LEAD_ORIGIN;
  await page.route('**/api/marketing-leads', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    expect(route.request().postDataJSON().fleetSize).toBe('76–150');
    attempts.push(new URL(route.request().url()).origin);
    keys.push(route.request().headers()['idempotency-key']);
    if (attempts.length === 1) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Not an intake receipt</p>' });
    }
    if (attempts.length === 2) {
      return route.fulfill({ status: 429, headers: { 'Retry-After': '60' }, json: { error: 'Rate limit' } });
    }
    return route.fulfill({
      status: 201,
      json: { id: 'fixture-lead-receipt', duplicate: false, notificationStatus: 'skipped' },
    });
  });

  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: 'Talk to us' }).click();
  const dialog = page.getByRole('dialog', { name: /Talk to Trovan/i });
  await dialog.getByRole('textbox', { name: /^Name\b/ }).fill('Test Operator');
  await dialog.getByLabel(/Work email/).fill('operator@example.test');
  await dialog.getByLabel(/Company/).fill('Synthetic Fleet');
  const send = dialog.getByRole('button', { name: /^Send request$/i });

  // Opening the form must not assign a fleet size on the operator's behalf.
  await send.click();
  await expect(dialog.locator('input:invalid').first()).toBeAttached();
  expect(attempts).toHaveLength(0);
  await dialog.getByRole('combobox', { name: /Fleet size/i }).click();
  await page.getByRole('option', { name: '76–150', exact: true }).click();

  // A proxy or SPA fallback can respond 200 even when no lead was recorded.
  await send.click();
  await expect(dialog.getByRole('alert').filter({ hasText: /could not confirm whether your request arrived/i })).toBeVisible();
  await expect(dialog.getByTestId('request-success')).toHaveCount(0);
  await expect(dialog.getByLabel(/Work email/)).toHaveValue('operator@example.test');
  await expect(dialog.getByRole('link', { name: /Email instead/i })).toBeVisible();

  await send.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').filter({hasText: /wait a minute/i})).toBeVisible();
  await dialog.getByLabel(/Optional notes/i).fill('Changed details are a separate request');
  await send.click();
  const receipt = dialog.getByTestId('request-success');
  await expect(receipt).toBeVisible();
  await expect(receipt).toBeFocused();
  expect(attempts).toHaveLength(3);
  if (productionOrigin) {
    expect(attempts).toEqual([productionOrigin, productionOrigin, productionOrigin]);
    expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/^[a-f0-9-]{36}$/);
    expect(keys[2]).not.toBe(keys[0]);
  }
});

for (const [path, button, requestType] of [
  ['/legal/exercise-rights', 'Make a privacy request', 'Privacy Rights Request'],
  ['/accessibility', 'Report an accessibility barrier', 'Support'],
] as const) {
  test(`${path} offers a keyboard-accessible, fleet-independent contact path`, async ({ page }) => {
    if (path === '/legal/exercise-rights') {
      await page.goto('/legal/privacy');
      const rights = page.getByRole('link', { name: 'Make a privacy request' });
      await rights.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/[/]legal[/]exercise-rights$/);
    } else {
      await page.goto(path);
    }
    const trigger = page.getByRole('button', { name: button });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: /Talk to Trovan/i });
    await expect(dialog.getByRole('combobox', { name: /Request type/i })).toContainText(requestType);
    const email = dialog.getByRole('link', { name: /sales@trytrovan\.com/ });
    await expect(email).toHaveAttribute('href', `mailto:sales@trytrovan.com?subject=${encodeURIComponent(`Trovan: ${requestType}`)}`);
    await expect(dialog.getByText(/keep customer records, route data, tracking links/i)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}
