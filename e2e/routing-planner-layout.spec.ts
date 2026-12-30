import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

async function routingReads(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-routing' });
  const failures = new Map<string, number>();
  const writes: string[] = [];
  const days: string[] = [];
  const feeds: Record<string, unknown> = {
    '/api/auth/me': { user: { id: 'dispatcher', organizationId: 'test-org', role: 'DISPATCHER' } },
    '/api/organizations/current': { organization: { id: 'test-org', serviceTimezone: 'America/Chicago' } },
    '/api/jobs': { jobs: [] }, '/api/vehicles': { vehicles: [] }, '/api/drivers': { drivers: [] },
  };
  await page.route(/arcgisonline\.com|arcgis\.com/, route => route.abort());
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (route.request().method() !== 'GET') {
      writes.push(path);
      return route.abort();
    }
    if (path === '/api/planner') days.push(url.searchParams.get('serviceDate') ?? '');
    const status = failures.get(path);
    if (status) return route.fulfill({ status, json: { message: 'Test service error' } });
    if (path === '/api/planner') return route.fulfill({ json: {
      plan: { id: 'plan-test', status: 'draft', serviceDate: days.at(-1) },
      groups: [], stops: [], unassignedJobs: [],
    } });
    return route.fulfill({ json: feeds[path] ?? {} });
  });
  return { failures, writes, days };
}

for (const [path, status, heading] of [
  ['/api/planner', 503, 'Routing data unavailable'],
  ['/api/drivers', 403, 'Routing access unavailable'],
  ['/api/organizations/current', 403, 'Routing access unavailable'],
] as const) {
  test(`planner recovery: ${path} ${status} is not an empty route day`, async ({ page }) => {
    const { failures, writes, days } = await routingReads(page);
    failures.set(path, status);
    await page.goto('/routing?dataMode=live&workspaceMode=production');
    await expect(page.getByRole('alert').filter({ hasText: heading })).toBeVisible();
    await expect(page.getByTestId('routing-workspace-page')).toHaveCount(0);
    if (path === '/api/organizations/current') expect(days).toEqual([]);
    failures.clear();
    await page.getByRole('button', { name: 'Retry routing data' }).press('Enter');
    await expect(page.getByTestId('routing-map-panel')).toBeVisible();
    expect(writes).toEqual([]);
  });
}

test('planner recovery: denied refresh hides cached map and cannot report success', async ({ page }) => {
  const { failures, writes, days } = await routingReads(page);
  await page.goto('/routing?dataMode=live&workspaceMode=production&serviceDate=2030-06-15');
  const refresh = page.getByTestId('routing-draft-refresh-button');
  await expect(refresh).toHaveText('Refresh draft');
  failures.set('/api/planner', 403);
  await refresh.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Routing access unavailable' })).toBeVisible();
  await expect(page.getByTestId('routing-map-panel')).toHaveCount(0);
  await expect(refresh).toHaveCount(0);
  failures.clear();
  await page.getByRole('button', { name: 'Retry routing data' }).press('Enter');
  await expect(refresh).toBeVisible();
  const success = page.getByText(/Route draft (saved|refreshed)/);
  await expect(success).toHaveCount(0);
  await refresh.press('Enter');
  await expect(success).toHaveText('Route draft refreshed from the latest planner data.');
  expect(days).toEqual(Array(4).fill('2030-06-15'));
  expect(writes).toEqual([]);
});

test('planner recovery: a failed day change retries the chosen date, not the previous plan', async ({ page }) => {
  const { failures, writes, days } = await routingReads(page);
  await page.goto('/routing?dataMode=live&workspaceMode=production&serviceDate=2030-06-15');
  const day = page.getByTestId('routing-service-date-control').locator('input');
  await expect(day).toHaveValue('2030-06-15');
  failures.set('/api/planner', 403);
  await page.getByRole('button', { name: 'Next route day' }).press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'Routing access unavailable' })).toBeVisible();
  await expect(page.getByTestId('routing-map-panel')).toHaveCount(0);
  failures.clear();
  await page.getByRole('button', { name: 'Retry routing data' }).press('Enter');
  await expect(day).toHaveValue('2030-06-16');
  expect(days).toEqual(['2030-06-15', '2030-06-16', '2030-06-16']);
  expect(writes).toEqual([]);
});

test('wide font metrics keep tablet planning actions beside the date and the map in view', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.setViewportSize({ width: 898, height: 778 });
  await page.goto('/routing');
  await page.getByTestId('routing-optimize-routes-button').waitFor();
  // Stress the count without compounding platform differences in the native date input and buttons.
  await page.addStyleTag({ content: '[data-testid="routing-planning-toolbar"] > p { letter-spacing: 4px !important; }' });
  await page.evaluate(() => document.fonts.ready);
  const date = page.getByTestId('routing-service-date-control');
  const optimize = page.getByTestId('routing-optimize-routes-button');
  await expect(optimize).toBeInViewport({ ratio: 1 });
  const dateBox = await date.boundingBox();
  const actionBox = await optimize.boundingBox();
  expect(actionBox!.y).toBeLessThan(dateBox!.y + dateBox!.height);
  const map = page.getByTestId('routing-map-panel').locator('.leaflet-container');
  await expect(map).toBeVisible();
  expect((await map.boundingBox())!.y).toBeLessThanOrEqual(250);
});

test('the route list, selected route and real map share the tablet’s first screen', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.setViewportSize({ width: 898, height: 778 });
  await page.goto('/routing');
  const map = page.getByTestId('routing-map-panel').locator('.leaflet-container');
  const checks = page.getByTestId('routing-warnings-toggle');
  await expect(checks).toHaveText(/Review \d+ checks/);
  await expect(map).toBeVisible();
  const canvas = await map.boundingBox();
  expect(canvas!.y).toBeLessThanOrEqual(250);
  expect(canvas!.height).toBeGreaterThan(350);
  const routes = page.getByTestId('routing-route-summaries-panel');
  const selected = routes.locator('button[aria-pressed="true"][data-testid^="routing-route-summary-"]');
  await expect(selected).toBeInViewport();
  const row = await selected.boundingBox();
  expect(row!.x + row!.width).toBeLessThanOrEqual(canvas!.x);
  expect(row!.y).toBeLessThan(canvas!.y + 90);
  await expect(page.getByTestId('routing-publish-readiness-alert')).toContainText('Publishing blocked');
  await expect(checks).toHaveAttribute('aria-expanded', 'false');
  const count = Number((await checks.innerText()).match(/\d+/)?.[0]);
  expect(count).toBeGreaterThan(6);
  await checks.press('Enter');
  await expect(checks).toHaveAttribute('aria-expanded', 'true');
  const blockers = page.getByRole('region', { name: 'Publish checks' });
  await expect(blockers.getByRole('listitem')).toHaveCount(count);
  await blockers.getByRole('listitem').last().scrollIntoViewIfNeeded();
  await expect(blockers.getByRole('listitem').last()).toBeInViewport();
  await checks.press('Enter');
  await expect(blockers).toBeHidden();
  const queue = page.getByRole('button', { name: /^Unassigned \d+$/ });
  const total = Number((await queue.innerText()).match(/\d+/)?.[0]);
  await queue.click();
  const unassigned = page.getByTestId('routing-planning-unassigned-panel');
  await expect(unassigned).toBeVisible();
  await expect(unassigned.locator('[data-testid^="routing-unassigned-job-"]')).toHaveCount(total);
  await expect(routes).toBeHidden();
  await expect(map).toBeInViewport();
  await page.getByRole('button', { name: /^Routes \d+$/ }).click();
  await expect(selected).toBeInViewport();
  await page.getByRole('button', { name: 'Plan totals', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Plan totals' })).toBeFocused();
  await expect(page.getByTestId('routing-planning-kpis')).toBeInViewport();
  await expect(page.getByTestId('routing-publish-summary-dialog')).toHaveCount(0);
});

test('Today uses the fleet day across UTC midnight and preserves a chosen date', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  // The preview fleet is in Chicago, still on December 15.
  await page.clock.setFixedTime(new Date('2026-12-16T01:30:00Z'));
  await page.goto('/routing');
  const day = page.getByTestId('routing-service-date-input');
  await expect(day).toHaveValue('2026-12-15');
  await page.getByRole('button', { name: 'Previous route day' }).click();
  await expect(day).toHaveValue('2026-12-14');
  await page.reload();
  await expect(day).toHaveValue('2026-12-14');
  await page.getByTestId('routing-service-date-control').getByRole('button', { name: 'Today' }).click();
  await expect(day).toHaveValue('2026-12-15');
  await expect(page).toHaveURL(/serviceDate=2026-12-15/);
});

test('dark mode keeps the map drawing control legible before and during selection', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.addInitScript(() => localStorage.setItem('trovan.theme.mode', 'dark'));
  await page.goto('/routing');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const draw = page.getByTestId('routing-map-draw-area');
  for (const pressed of ['false', 'true']) {
    await expect(draw).toHaveAttribute('aria-pressed', pressed);
    const contrast = await draw.evaluate(button => {
      const luminance = (css: string) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).reduce((sum, n, i) => {
        const c = Number(n) / 255;
        return sum + (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][i];
      }, 0);
      const style = getComputedStyle(button);
      const background = style.backgroundColor === 'rgba(0, 0, 0, 0)'
        ? getComputedStyle(button.closest('.MuiPaper-root')!).backgroundColor
        : style.backgroundColor;
      const [low, high] = [luminance(style.color), luminance(background)].sort((a, b) => a - b);
      return (high + 0.05) / (low + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    await draw.press('Enter');
  }
});

test('phone planner switches between the map, route list and jobs without losing route focus', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/routing');
  const views = page.getByTestId('routing-compact-panel-toggle');
  await expect(page.getByTestId('routing-warnings-toggle')).toHaveText(/Review \d+ checks/);
  await expect(views).toBeInViewport();
  await expect(page.getByTestId('routing-map-panel').locator('.leaflet-container')).toBeInViewport();
  await views.getByRole('button', { name: 'Routes', exact: true }).click();
  const rows = page.getByTestId('routing-route-summaries-panel').locator('button[data-testid^="routing-route-summary-"]');
  const secondRoute = rows.filter({ hasText: 'RT-2' });
  await secondRoute.click();
  await expect(secondRoute).toHaveAttribute('aria-pressed', 'true');
  await views.getByRole('button', { name: 'Jobs', exact: true }).click();
  await expect(page.getByText('Draft job selection')).toBeVisible();
  await views.getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.getByTestId('routing-map-panel')).toContainText('RT-2');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
