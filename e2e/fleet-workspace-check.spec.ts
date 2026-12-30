import { expect, test } from '@playwright/test';
import { verifySharedRouteLinks } from './helpers/fleet-workspace';
import { preparePreviewSession } from './helpers/preview-session';

const pairs = new Set([JSON.stringify(['route-beta-002', 'stop-two'])]);

test('the workspace check expands the matching dispatch row without dispatching or collapsing it again', async ({ page, context }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/dispatch');
  const row = page.getByTestId('dispatch-route-card-route-beta-002');
  const toggle = row.getByRole('button', { name: /^Select / });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const driver = await context.newPage();
  await driver.setContent('<a href="/driver/route-runs/route-alpha-001">Other</a><a href="/driver/route-runs/route-beta-002">Open</a>');
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/route-runs/')) writes.push(request.method());
  });
  await verifySharedRouteLinks(page, driver, pairs);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await verifySharedRouteLinks(page, driver, pairs);
  await expect(row.getByRole('link', { name: 'View route' })).toHaveAttribute('href', '/route-runs/route-beta-002');
  expect(writes).toEqual([]);
});

test('an unrelated incident or hidden driver link cannot prove a shared route', async ({ page, context }) => {
  const driver = await context.newPage();
  await page.setContent(`
    <main data-testid="dispatch-board-page">
      <a href="/route-runs/route-beta-002">Unrelated incident</a>
      <div data-testid="dispatch-route-card-route-beta-002">
        <button aria-expanded="true">Select Beta</button>
        <a href="/route-runs/route-alpha-001">View route</a>
      </div>
    </main>`);
  await driver.setContent('<a href="/driver/route-runs/route-alpha-001">Other</a><a hidden href="/driver/route-runs/route-beta-002">Open</a>');
  await expect(verifySharedRouteLinks(page, driver, pairs)).rejects.toThrow(/Matching visible dispatch row/);
  await driver.getByText('Open').evaluate(link => link.removeAttribute('hidden'));
  await expect(verifySharedRouteLinks(page, driver, pairs)).rejects.toThrow(/toHaveAttribute/);
});
