import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

test('desk actions and filters remain keyboard operable without submitting anything', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.setViewportSize({ width: 898, height: 778 });
  await page.goto('/dispatch');
  const more = page.getByRole('button', { name: 'More dispatch actions' });
  for (const [name, title] of [['Send Updates', 'Send Route Updates'], ['Reassign', 'Reassign Route'], ['Hold', 'Create Exception']]) {
    await more.press('Enter');
    await page.getByRole('menuitem', { name, exact: true }).press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(title);
    await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(more).toBeFocused();
  }
  const filters = page.getByRole('button', { name: /^Filters/ });
  await filters.press('Enter');
  await page.getByRole('combobox', { name: /Route driver/ }).press('Enter');
  await page.getByRole('option', { name: 'Anna Quinn' }).press('Enter');
  await expect(filters).toHaveAccessibleName('Filters (1 active)');
  await expect(page.getByRole('combobox', { name: /Job Status/ })).toBeVisible();
  await page.getByRole('button', { name: 'Reset filters' }).press('Enter');
  await expect(filters).toHaveAccessibleName('Filters');
  await filters.press('Enter');
  await expect(filters).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('combobox', { name: /Route driver/ })).toHaveCount(0);
});

test('a stop-specific delay never borrows a different arrival or a route estimate', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-desk' });
  const routeId = 'route-test-777';
  const stops = [
    { id: 'first', routeId, stopSequence: 1, plannedArrival: '2026-12-15T15:00:00Z', actualArrival: '2026-12-15T15:23:00Z' },
    { id: 'second', routeId, stopSequence: 2, plannedArrival: '2026-12-15T15:40:00Z' },
  ];
  const incident = { routeId, code: 'DELAY', status: 'OPEN', message: 'Review reported delay.' };
  const feeds = {
    '/api/auth/me': { user: { id: 'dispatch', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org' } },
    '/api/organizations/current': { organization: { id: 'test-org', name: 'Test', serviceTimezone: 'America/Chicago' } },
    '/api/dispatch/board': {
      routeRuns: [{ id: routeId, status: 'in_progress', eta: '2026-12-15T16:15:00Z' }],
      routeRunStops: stops,
      exceptions: [
        { ...incident, id: 'first-incident', routeRunStopId: 'first' },
        { ...incident, id: 'second-incident', routeRunStopId: 'second' },
        { ...incident, id: 'route-incident' },
      ],
    },
    '/api/dispatch/routes': { routes: [] }, '/api/jobs': { jobs: [] },
    '/api/drivers': { drivers: [] }, '/api/vehicles': { vehicles: [] },
    '/api/tracking/overview': { vehicles: [] },
  };
  for (const [path, json] of Object.entries(feeds)) await page.route('**' + path, route => route.fulfill({ json }));
  await page.goto('/dispatch?dataMode=live');
  const inbox = page.getByRole('region', { name: 'Exceptions inbox' });
  const items = inbox.getByRole('article');
  await expect(items).toHaveCount(3);
  const first = items.filter({ hasText: 'Stop 1' });
  await expect(first).toContainText('23 min late');
  await expect(first).toContainText('Arrived9:23 AM CST');
  const second = items.filter({ hasText: 'Stop 2' });
  await expect(second).toContainText('DELAY');
  await expect(second).not.toContainText(/Arrived|Route ETA|min late/);
  const estimate = items.filter({ hasText: 'Route ETA' });
  await expect(estimate).toContainText('Estimated 35 min late');
  await expect(estimate).not.toContainText(/Arrived|Stop 1|Stop 2/);
  await expect(inbox.getByRole('button', { name: 'Locate route on map' })).toHaveCount(0);
});
