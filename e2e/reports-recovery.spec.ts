import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const mode of ['light', 'dark']) {
  for (const width of [1536, 898, 390]) {
    test(`Reports distinguish failure, cached results and denied access ${width}px ${mode}`, async ({ page, context }) => {
      await preparePreviewSession(page, { role: 'dispatcher', authToken: 'synthetic-reports-recovery' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
        id: 'test-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'test-org',
      } } }));
      const report = {
        generatedAt: '2026-09-15T12:00:00.000Z',
        serviceLevel: { timedStops: 54, proofScopeStops: 50, onTimeRate: 87, proofCaptureRate: 76, exceptionRate: 4, completedRouteRunsLast7Days: 3 },
        operations: { totalRouteRuns: 17, activeRouteRuns: 7, plannedRouteRuns: 7, averageRouteDistanceKm: 42, averageRouteDurationMinutes: 55 },
        fleet: { totalVehicles: 12, activeVehicles: 9, vehiclesReportingRecently: 8, totalDrivers: 11, activeDrivers: 8 },
        workload: { totalStops: 85, servicedStops: 60, openExceptions: 2 },
        routeStatusBreakdown: [{ status: 'assigned', count: 7 }],
        exceptionStatusBreakdown: [{ status: 'OPEN', count: 2 }],
      };
      const { routeStatusBreakdown, ...summary } = report;
      const envelope = { data: { ...summary, items: routeStatusBreakdown, total: routeStatusBreakdown.length } };
      let status = 503;
      let reads = 0;
      let hold = false;
      let release: (() => void) | undefined;
      await page.route('**/api/metrics/overview', async route => {
        reads++;
        if (hold) await new Promise<void>(resolve => { release = resolve; });
        await route.fulfill({ status, json: status === 200 ? (mode === 'light' ? envelope : report) : { message: 'Report unavailable' } });
      });
      await page.goto('/analytics?dataMode=live', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Reports', level: 1, exact: true })).toHaveCount(1);
      await expect(page.getByRole('alert')).toContainText('This does not mean there was no activity');
      await expect(page.getByText('On-time rate', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Export', exact: true })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u10-reports-initial-${width}-${mode}.png` });
      status = 200;
      await page.getByRole('button', { name: 'Retry reports' }).focus();
      await page.keyboard.press('Enter');
      const onTime = page.getByText('On-time rate', { exact: true }).locator('..');
      await expect(onTime).toContainText('87%');
      await expect(page.getByText('Reports', { exact: true })).toHaveCount(2); // Sidebar link and one page heading.
      await expect(page.getByRole('button', { name: 'View', exact: true })).toHaveCount(0);
      await expect(page.getByText(/^(Overview|Detailed) view$/)).toHaveCount(0);
      const exportButton = page.getByRole('button', { name: 'Export', exact: true });
      await expect(exportButton).toBeEnabled();
      const downloadPromise = page.waitForEvent('download');
      await exportButton.focus();
      await page.keyboard.press('Enter');
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('trovan-analytics-overview.json');
      const stream = await download.createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toEqual(report);

      const before = reads;
      status = 503;
      await context.setOffline(true);
      await context.setOffline(false);
      await expect.poll(() => reads).toBeGreaterThan(before);
      await expect(page.getByRole('alert')).toContainText('Report refresh failed');
      await expect(page.getByRole('alert')).toContainText('Last successful load:');
      await expect(onTime).toContainText('87%');
      await expect(exportButton).toBeDisabled();
      await expect(page.getByText('Live', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u10-reports-stale-${width}-${mode}.png` });

      status = 403;
      await page.getByRole('button', { name: 'Retry reports' }).click();
      await expect(page.getByRole('heading', { name: 'Reports unavailable' })).toBeVisible();
      await expect(onTime).toHaveCount(0);
      await expect(exportButton).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u10-reports-denied-${width}-${mode}.png` });
      status = 200;
      hold = true;
      await page.getByRole('button', { name: 'Retry reports' }).focus();
      await page.keyboard.press('Space');
      await expect.poll(() => Boolean(release)).toBe(true);
      await expect(page.getByRole('button', { name: 'Retry reports' })).toBeDisabled();
      await expect(onTime).toHaveCount(0);
      release!();
      await expect(onTime).toContainText('87%');
      await expect(exportButton).toBeEnabled();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.screenshot({ path: `.tmp/playwright/u10-reports-recovered-${width}-${mode}.png` });
    });
  }
}
