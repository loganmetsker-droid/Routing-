import { expect, type Page } from '@playwright/test';

// The board starts collapsed. An exception link may be visible for an unrelated
// route; use only a row shared with the driver's rendered, API-confirmed work.
export async function verifySharedRouteLinks(desk: Page, driver: Page, matchingPairs: Set<string>) {
  const ids = new Set<string>();
  for (const pair of matchingPairs) {
    const [route, stop] = JSON.parse(pair);
    if (typeof route === 'string' && /^[a-zA-Z0-9_-]+$/.test(route) && typeof stop === 'string' && stop) {
      ids.add(route);
    }
  }
  if (!ids.size) throw new Error('Missing shared route and stop');

  const rows = desk.getByTestId('dispatch-board-page').locator('[data-testid^="dispatch-route-card-"]:visible');
  const links = driver.locator('a[href^="/driver/route-runs/"]:visible');
  let routeId = '';
  await expect.poll(async () => {
    const [cards, destinations] = await Promise.all([
      rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid'))),
      links.evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))),
    ]);
    routeId = [...ids].find(id => cards.includes('dispatch-route-card-' + id) &&
      destinations.includes('/driver/route-runs/' + id)) ?? '';
    return Boolean(routeId);
  }, { message: 'Matching visible dispatch row and driver route required' }).toBe(true);

  const row = desk.getByTestId('dispatch-route-card-' + routeId);
  const toggle = row.getByRole('button', { name: /^Select / });
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const detail = row.getByRole('link', { name: 'View route', exact: true });
  await expect(detail).toBeVisible();
  await expect(detail).toHaveAttribute('href', '/route-runs/' + routeId);
  await expect(driver.locator('a[href="/driver/route-runs/' + routeId + '"]')).toBeVisible();
}
