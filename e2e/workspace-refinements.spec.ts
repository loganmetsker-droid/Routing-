import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test('a zero-result customer search is clear and reversible from the keyboard', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/customers');
  const customerRows = page.getByRole('table').first().locator('tbody tr');
  await expect(customerRows.first()).toBeVisible();
  const count = await customerRows.count();
  await page.getByRole('textbox', { name: 'Search customers' }).fill('no-such-customer-7268');
  await expect(customerRows).toHaveCount(0);
  await expect(page.getByText('No customers match your filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).press('Enter');
  await expect(customerRows).toHaveCount(count);
});

test('owner links select the right settings panel and Back follows keyboard navigation', async ({ page }) => {
  await preparePreviewSession(page, { role: 'owner' });
  await page.goto('/billing');
  const panel = (name: string) => page.getByRole('heading', { level: 2, name, exact: true });
  await expect(panel('Billing')).toBeVisible();
  await page.getByRole('button', { name: /^Integrations/, pressed: false }).press('Enter');
  await expect(page).toHaveURL(/\/integrations(\?|$)/);
  await expect(panel('Integrations')).toBeVisible();
  await page.goBack();
  await expect(panel('Billing')).toBeVisible();
});

test('Back restores the dispatch board after opening a route with Enter', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.setViewportSize({ width: 898, height: 652 });
  await page.goto('/dispatch');
  const card = page.getByTestId('dispatch-route-card-route-alpha-001');
  await card.getByRole('button', { expanded: false }).press('Enter');
  const link = card.getByRole('link', { name: 'View route' });
  await link.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await link.focus();
  const position = () => page.locator('[data-workspace-scroll]').evaluate(node => Math.round(node.scrollTop));
  const before = await position();
  expect(before).toBeGreaterThan(50);
  await link.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: /^Route / })).toBeFocused();
  await page.goBack();
  await expect(link).toBeVisible();
  await expect.poll(position).toBe(before);
});
