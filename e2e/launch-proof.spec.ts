import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadStartedPreviewRoute } from './helpers/started-preview-route';
import {
  preparePreviewSession,
  type PreviewSessionRole,
} from './helpers/preview-session';

type PreviewSeed = {
  jobs: Array<{
    id: string;
    customerName?: string | null;
    status?: string | null;
    assignedRouteId?: string | null;
  }>;
  routes: Array<{
    status?: string | null;
    workflowStatus?: string | null;
    driverId?: string | null;
    jobIds: string[];
    totalDistanceKm?: number | null;
    totalDurationMinutes?: number | null;
    optimizedStops?: unknown[];
    planningWarnings?: unknown[];
    vehicleId?: string | null;
    createdAt?: string | null;
    dispatchedAt?: string | null;
    routeData?: { route?: Array<Record<string, unknown>> } | null;
  }>;
  vehicles: Array<{
    status?: string | null;
    vehicleType?: string | null;
    type?: string | null;
  }>;
  drivers: Array<{
    status?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
    phone?: string | null;
    licenseNumber?: string | null;
    assignedVehicleId?: string | null;
  }>;
};

const calculationProof: Array<Record<string, unknown>> = [];
const conditionalControlProof: Array<Record<string, unknown>> = [];
let proofRunFailed = false;

async function readPreviewState(page: Page): Promise<PreviewSeed> {
  const raw = await page.evaluate(() => window.localStorage.getItem('trovan-preview-state-v2'));
  expect(raw).toBeTruthy();
  return JSON.parse(raw || '{}') as PreviewSeed;
}

async function gotoReady(page: Page, path: string) {
  const role: PreviewSessionRole = path.startsWith('/driver/')
    ? 'driver'
    : 'dispatcher';
  const authToken =
    role === 'driver'
      ? process.env.STAGING_DRIVER_AUTH_TOKEN ||
        process.env.LAUNCH_AUDIT_DRIVER_AUTH_TOKEN ||
        ''
      : process.env.LAUNCH_AUDIT_AUTH_TOKEN ||
        process.env.STAGING_AUTH_TOKEN ||
        '';
  await preparePreviewSession(page, {
    role,
    authToken,
    resetPreviewState: !path.startsWith('/route-runs/') && !path.startsWith('/driver/route-runs/'),
  });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.locator('#root').waitFor({ state: 'visible' });
  if (path.startsWith('/driver/')) {
    await page.getByTestId('driver-route-run-page').waitFor({ state: 'visible' });
  } else if (path === '/pricing') {
    await page.getByRole('heading', { name: /pricing/i }).first().waitFor({ state: 'visible' });
  } else {
    await page.getByRole('button', { name: /^(Collapse|Expand) sidebar$/ }).waitFor({ state: 'visible' });
  }
  await expect(page.getByText(/Workspace Failed To Render/i)).toHaveCount(0);
}

const roundedPercent = (value: number, total: number) =>
  total > 0 ? Math.round((value / total) * 100) : 0;

test.describe('launch calculation and control proof', () => {
  test.afterEach(({}, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) {
      proofRunFailed = true;
    }
  });

  test.afterAll(() => {
    const artifactDirectory = resolve(process.cwd(), '.codex/launch-audit');
    mkdirSync(artifactDirectory, { recursive: true });
    writeFileSync(
      resolve(artifactDirectory, 'calculation-proof.json'),
      `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        status: proofRunFailed ? 'failed' : 'passed',
        checks: calculationProof,
      }, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      resolve(artifactDirectory, 'conditional-control-proof.json'),
      `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        status: proofRunFailed ? 'failed' : 'passed',
        checks: conditionalControlProof,
      }, null, 2)}\n`,
      'utf8',
    );
  });

  test('global shell controls have observable outcomes', async ({ page }) => {
    await gotoReady(page, '/dashboard');

    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();

    await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.getByRole('button', { name: 'Notifications' }).click();
    await expect(page.getByText('18 sent, 2 failed, and 1 unconfirmed in the last 24 hours.')).toBeVisible();
    await expect(page.getByText(/Unconfirmed sends need provider reconciliation/)).toBeVisible();
    await expect(page.getByText('Email ready · SMS disabled')).toBeVisible();
    await expect(page.getByText(/no notifications|all caught up/i)).toHaveCount(0);
    await page.getByRole('link', { name: 'Open exceptions', exact: true }).click();
    await expect(page).toHaveURL(/\/exceptions$/);

    await gotoReady(page, '/dashboard');
    await page.getByRole('button', { name: 'Open map', exact: true }).click();
    await expect(page).toHaveURL(/\/tracking$/);
  });

  test('public ROI calculator reconciles every displayed output and caps impossible mileage savings', async ({ page }) => {
    await gotoReady(page, '/pricing');
    const calculator = page.getByTestId('roi-calculator');
    const inputs = {
      routesPerDay: 10,
      stopsPerRoute: 20,
      deliveryDaysPerWeek: 4,
      avgDriverHourlyCost: 30,
      avgMilesPerRoute: 5,
      estimatedMinutesSavedPerRoute: 15,
      estimatedMilesSavedPerRoute: 8,
      failedDeliveryCost: 100,
      failedDeliveriesAvoidedPerWeek: 2,
      costPerMile: 0.75,
    };
    const valuesByLabel: Array<[string, number]> = [
      ['Routes per day', inputs.routesPerDay],
      ['Stops per route', inputs.stopsPerRoute],
      ['Delivery days per week', inputs.deliveryDaysPerWeek],
      ['Average driver hourly cost', inputs.avgDriverHourlyCost],
      ['Average miles per route', inputs.avgMilesPerRoute],
      ['Estimated minutes saved per route', inputs.estimatedMinutesSavedPerRoute],
      ['Estimated miles saved per route', inputs.estimatedMilesSavedPerRoute],
      ['Failed delivery cost', inputs.failedDeliveryCost],
      ['Failed deliveries avoided per week', inputs.failedDeliveriesAvoidedPerWeek],
      ['Cost per mile', inputs.costPerMile],
    ];
    for (const [label, value] of valuesByLabel) {
      await calculator.getByLabel(label).fill(String(value));
    }

    const monthlyLabor = inputs.routesPerDay * inputs.deliveryDaysPerWeek * (inputs.estimatedMinutesSavedPerRoute / 60) * inputs.avgDriverHourlyCost * 4.33;
    const effectiveMilesSaved = Math.min(inputs.estimatedMilesSavedPerRoute, inputs.avgMilesPerRoute);
    const monthlyMileage = inputs.routesPerDay * inputs.deliveryDaysPerWeek * effectiveMilesSaved * inputs.costPerMile * 4.33;
    const monthlyFailed = inputs.failedDeliveryCost * inputs.failedDeliveriesAvoidedPerWeek * 4.33;
    const total = monthlyLabor + monthlyMileage + monthlyFailed;
    const routeDays = inputs.routesPerDay * inputs.deliveryDaysPerWeek * 4.33;
    const perRoute = total / routeDays;
    const breakEven = Math.ceil(899 / perRoute);
    const currency = (value: number) => new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }).format(value);

    await expect(calculator.getByText(currency(total), { exact: true })).toBeVisible();
    await expect(calculator.getByText('Labor savings', { exact: true }).locator('..')).toContainText(currency(monthlyLabor));
    await expect(calculator.getByText('Mileage/fuel savings', { exact: true }).locator('..')).toContainText(currency(monthlyMileage));
    await expect(calculator.getByText('Avoided failed-delivery cost', { exact: true }).locator('..')).toContainText(currency(monthlyFailed));
    await expect(calculator.getByText('Estimated savings per route', { exact: true }).locator('..')).toContainText(currency(perRoute));
    await expect(calculator).toContainText(`Based on ${(inputs.routesPerDay * inputs.stopsPerRoute * inputs.deliveryDaysPerWeek).toLocaleString()} weekly stops`);
    await expect(calculator).toContainText(`Break-even estimate against the Scale package: ${breakEven} route runs`);
    await expect(calculator.getByRole('alert').filter({ hasText: 'capped at the average miles per route' })).toBeVisible();
    calculationProof.push({ area: 'public-pricing-roi', status: 'passed', inputs: valuesByLabel.length, outputs: 7 });
  });

  test('dashboard KPIs and status totals reconcile with the preview records', async ({ page }) => {
    await gotoReady(page, '/dashboard');
    await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show operational reports & setup' }).click();
    const seed = await readPreviewState(page);

    const activeRoutes = seed.routes.filter((route) =>
      ['assigned', 'ready_for_dispatch', 'in_progress'].includes(
        String(route.workflowStatus || route.status || '').toLowerCase(),
      ),
    ).length;
    const readyVehicles = seed.vehicles.filter((vehicle) =>
      ['available', 'active', 'ready'].includes(String(vehicle.status || '').toLowerCase()),
    ).length;
    const activeDrivers = seed.drivers.filter((driver) =>
      ['active', 'on_duty', 'on_route'].includes(String(driver.status || '').toLowerCase()),
    ).length;
    const openExceptions = seed.routes.filter(
      (route) => String(route.status).toLowerCase() === 'in_progress',
    ).length;

    await expect(page.getByText('Jobs Today', { exact: true }).locator('..')).toContainText(String(seed.jobs.length));
    await expect(page.getByText('On-Time Rate', { exact: true }).locator('..')).toContainText('0%');
    await expect(page.getByText('Active Routes', { exact: true }).locator('..')).toContainText(String(activeRoutes));
    await expect(page.getByText('Vehicles in Service', { exact: true }).locator('..')).toContainText(`${readyVehicles} / ${seed.vehicles.length}`);
    await expect(page.getByText('Driver Utilization', { exact: true }).locator('..')).toContainText(`${roundedPercent(activeDrivers, seed.drivers.length)}%`);
    await expect(page.getByText('Require Attention', { exact: true }).locator('..')).toContainText(String(openExceptions));

    const completedJobs = seed.jobs.filter((job) => ['completed', 'delivered'].includes(String(job.status).toLowerCase())).length;
    const inProgressJobs = seed.jobs.filter((job) => ['in_progress', 'en_route', 'arrived'].includes(String(job.status).toLowerCase())).length;
    const failedJobs = seed.jobs.filter((job) => ['failed', 'cancelled', 'canceled', 'exception'].includes(String(job.status).toLowerCase())).length;
    const pendingJobs = seed.jobs.length - completedJobs - inProgressJobs - failedJobs;

    await expect(page.getByText(`Completed ${completedJobs}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`In Progress ${inProgressJobs}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Pending ${pendingJobs}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Failed / Cancelled ${failedJobs}`, { exact: true })).toBeVisible();
    expect(completedJobs + inProgressJobs + pendingJobs + failedJobs).toBe(seed.jobs.length);

    const totalMiles = Number(
      (seed.routes.reduce((sum, route) => sum + Number(route.totalDistanceKm || 0), 0) * 0.621371).toFixed(2),
    );
    const totalMinutes = seed.routes.reduce(
      (sum, route) => sum + Number(route.totalDurationMinutes || 0),
      0,
    );
    const milesSaved = totalMiles * 0.25;
    const fuelSavings = milesSaved * 0.685;
    const laborSavings = (totalMinutes * 0.12 / 60) * 60;
    const estimatedRunCost = totalMiles * 0.685 + (totalMinutes / 60) * 60;
    const roi = estimatedRunCost > 0
      ? Math.round(((fuelSavings + laborSavings) / estimatedRunCost) * 100)
      : 0;

    await expect(page.getByText('Miles Saved', { exact: true }).locator('..')).toContainText(`${milesSaved.toFixed(1)} mi`);
    await expect(page.getByText('Fuel Savings', { exact: true }).locator('..')).toContainText(`$${fuelSavings.toFixed(2)}`);
    await expect(page.getByText('Labor Savings', { exact: true }).locator('..')).toContainText(`$${laborSavings.toFixed(2)}`);
    await expect(page.getByText('ROI', { exact: true }).locator('..')).toContainText(`${roi}%`);

    for (const route of seed.routes) {
      const row = page.getByTestId('operations-dashboard-reports').getByText(route.id.replace(/^route-/, 'Route '), { exact: false }).first().locator('..');
      await expect(row).toContainText('0%');
    }
    calculationProof.push({ area: 'dashboard', status: 'passed', records: seed.jobs.length });
  });

  test('routing coverage is zero for an empty route day', async ({ page }) => {
    await gotoReady(page, '/routing?serviceDate=2026-06-03&workspaceMode=test&scenario=empty-route-day');
    await expect(page.getByTestId('routing-empty-route-day-state')).toBeVisible();
    const kpis = page.getByTestId('routing-planning-kpis');
    await expect(kpis).toContainText('Planned coverage');
    await expect(kpis).toContainText('0 of 0 jobs routed');
    await expect(kpis).toContainText('0%');
    await expect(kpis).not.toContainText('SLA');
  });

  test('routing coverage does not subtract driver blockers from routed jobs', async ({ page }) => {
    await gotoReady(page, '/routing?serviceDate=2026-06-03&workspaceMode=test&scenario=no-drivers');
    await expect(page.getByTestId('routing-no-drivers-state')).toBeVisible();
    const kpis = page.getByTestId('routing-planning-kpis');
    await expect(kpis).toContainText('Planned coverage');
    await expect(kpis).toContainText('100%');
    const counts = (await kpis.innerText()).match(/(\d+) of (\d+) jobs routed/);
    expect(counts).not.toBeNull();
    expect(Number(counts?.[1])).toBeGreaterThan(0);
    expect(counts?.[1]).toBe(counts?.[2]);
    await expect(kpis).not.toContainText('SLA');
  });

  test('routing planning metrics reconcile with route groups and blockers', async ({ page }) => {
    await gotoReady(page, '/routing');
    const seed = await readPreviewState(page);
    const kpis = page.getByTestId('routing-planning-kpis');
    await expect(kpis).toBeVisible();

    const routeDistancesKm = seed.routes.map((route) => Math.max(route.jobIds.length, 1) * 7.4);
    const routeDurations = seed.routes.map((route) => route.jobIds.length * 14 + (route.jobIds.length ? 10 : 0));
    const totalDistanceKm = routeDistancesKm.reduce((sum, value) => sum + value, 0);
    const totalDistanceMiles = totalDistanceKm * 0.621371;
    const totalDurationMinutes = routeDurations.reduce((sum, value) => sum + value, 0);
    const averageDistanceKm = totalDistanceKm / routeDistancesKm.length;
    const maxDistanceSpreadKm = Math.max(...routeDistancesKm.map((value) => Math.abs(value - averageDistanceKm)));
    const balanceScore = Math.max(0, Math.round(100 - (maxDistanceSpreadKm / averageDistanceKm) * 100));
    const routedJobs = seed.routes.reduce((sum, route) => sum + route.jobIds.length, 0);
    const openBlockers = seed.routes.filter((route) => !route.driverId).length;
    const plannedCoverage = roundedPercent(routedJobs, seed.jobs.length);

    await expect(kpis).toContainText(`${totalDistanceMiles.toFixed(1)} mi`);
    await expect(kpis).toContainText(`$${(totalDistanceMiles * 0.68).toFixed(2)}`);
    await expect(kpis).toContainText('1h 26m');
    await expect(kpis).toContainText(`${balanceScore} / 100`);
    await expect(kpis).toContainText('Planned coverage');
    await expect(kpis).toContainText(`${plannedCoverage}%`);
    await expect(kpis).toContainText(`${routedJobs} of ${seed.jobs.length} jobs routed`);
    await expect(kpis).not.toContainText('SLA');
    expect(routedJobs).toBe(4);
    expect(seed.jobs).toHaveLength(54);
    expect(plannedCoverage).toBe(7);
    expect(openBlockers).toBeGreaterThan(0);
    expect(totalDurationMinutes).toBe(86);
    calculationProof.push({ area: 'routing', status: 'passed', routes: seed.routes.length });
  });

  test('analytics percentages and averages reconcile with source records', async ({ page }) => {
    await gotoReady(page, '/analytics');
    const seed = await readPreviewState(page);

    const totalRoutes = seed.routes.length;
    const exceptionRoutes = seed.routes.filter((route) => (route.planningWarnings?.length || 0) > 0).length;
    const activeRoutes = seed.routes.filter((route) => ['assigned', 'in_progress'].includes(String(route.status).toLowerCase())).length;
    const plannedRoutes = seed.routes.filter((route) => String(route.status).toLowerCase() === 'planned').length;
    const activeVehicles = seed.vehicles.filter((vehicle) => ['available', 'in_use', 'active'].includes(String(vehicle.status).toLowerCase())).length;
    const activeDrivers = seed.drivers.filter((driver) => ['active', 'on_duty', 'on_route'].includes(String(driver.status).toLowerCase())).length;
    const averageDistanceKm = Number((seed.routes.reduce((sum, route) => sum + Number(route.totalDistanceKm || 0), 0) / totalRoutes).toFixed(1));
    const averageDuration = Number((seed.routes.reduce((sum, route) => sum + Number(route.totalDurationMinutes || 0), 0) / totalRoutes).toFixed(1));
    const exceptionRate = Number(((exceptionRoutes / totalRoutes) * 100).toFixed(1));
    await expect(page.getByText('On-time rate', { exact: true }).locator('..')).toContainText('—');
    await expect(page.getByText('Arrival timing unavailable').first()).toBeVisible();
    await expect(page.getByText('Active routes', { exact: true }).locator('..')).toContainText(String(activeRoutes));
    await expect(page.getByText('Open exceptions', { exact: true }).locator('..')).toContainText(String(exceptionRoutes));
    await expect(page.getByText('Average distance', { exact: true }).locator('..')).toContainText(`${(averageDistanceKm * 0.621371).toFixed(1)} mi`);
    await expect(page.getByText('Average duration', { exact: true }).locator('..')).toContainText(`${averageDuration} min`);
    await expect(page.getByText(`${roundedPercent(activeVehicles, seed.vehicles.length)}% ready`, { exact: true })).toBeVisible();
    await expect(page.getByText('Active drivers', { exact: true }).locator('..')).toContainText(`${activeDrivers} of ${seed.drivers.length}`);
    await expect(page.getByText('Planning backlog', { exact: true }).locator('..')).toContainText(String(plannedRoutes));
    await expect(page.getByText(`${exceptionRate}%`, { exact: true })).toBeVisible();
    calculationProof.push({ area: 'analytics', status: 'passed', routes: seed.routes.length });
  });

  test('driver KPIs reconcile with driver assignments and saved fields', async ({ page }) => {
    await gotoReady(page, '/drivers');
    const seed = await readPreviewState(page);
    const active = seed.drivers.filter((driver) => String(driver.status || '').toUpperCase() === 'ACTIVE');
    const assignedVehicles = active.filter((driver) => Boolean(driver.assignedVehicleId));
    const offShift = seed.drivers.filter((driver) =>
      ['OFF_DUTY', 'INACTIVE'].includes(String(driver.status || '').toUpperCase()),
    );
    const complianceIssues = seed.drivers.filter((driver) => !driver.phone || !driver.licenseNumber);
    await expect(page.getByText(`Active roster${active.length}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Vehicle assignments${assignedVehicles.length}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Off Shift${offShift.length}`, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(`Compliance Issues${complianceIssues.length}`, { exact: true })).toBeVisible();
    await expect(page.getByText('Saved active driver records', { exact: true })).toBeVisible();
    await expect(page.getByText('Active drivers with a vehicle', { exact: true })).toBeVisible();
    await expect(page.getByText('On Route', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Utilization', { exact: true })).toHaveCount(0);
    await expect(page.getByText(`Showing 1 to ${seed.drivers.length} of ${seed.drivers.length} drivers`, { exact: true })).toBeVisible();
    calculationProof.push({ area: 'drivers', status: 'passed', records: seed.drivers.length });
  });

  test('vehicle type totals reconcile with every saved vehicle record', async ({ page }) => {
    await gotoReady(page, '/vehicles');
    const seed = await readPreviewState(page);
    const aliases: Record<string, string> = { van: 'cargo_van', truck: 'box_truck', semi_tractor: 'semi_truck' };
    const normalizeType = (value?: string | null) => {
      const type = String(value || 'box_truck').trim().toLowerCase();
      return aliases[type] || type;
    };
    const profiles: Record<string, string> = {
      car: 'Car',
      pickup: 'Pickup',
      cargo_van: 'Cargo van',
      sprinter_van: 'Sprinter van',
      box_truck: 'Box truck',
      straight_truck: 'Straight truck',
      semi_truck: 'Semi truck',
      reefer: 'Reefer',
      flatbed: 'Flatbed',
    };

    await expect(page.getByText(`All ${seed.vehicles.length}`, { exact: true })).toBeVisible();
    for (const [type, label] of Object.entries(profiles)) {
      const count = seed.vehicles.filter((vehicle) => normalizeType(vehicle.vehicleType || vehicle.type) === type).length;
      await expect(page.getByText(`${label} ${count}`, { exact: true })).toBeVisible();
    }
    const directoryRows = page.getByRole('table').getByRole('row');
    await expect(directoryRows).toHaveCount(seed.vehicles.length + 1);
    calculationProof.push({ area: 'vehicles', status: 'passed', records: seed.vehicles.length });
  });

  test('job queue totals reconcile with assignment and lifecycle state', async ({ page }) => {
    await gotoReady(page, '/jobs');
    await page.getByRole('button', { name: 'List', exact: true }).click();
    const seed = await readPreviewState(page);
    const active = seed.jobs.filter((job) => String(job.status).toLowerCase() !== 'archived');

    await expect(page.getByText(`${active.length} active`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Showing 1 - ${active.length} of ${active.length} jobs`, { exact: true })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select all visible jobs', exact: true })).toBeVisible();
    await expect(page.getByTestId('jobs-bulk-bar')).toHaveCount(0);
    await expect(page.getByTestId('jobs-table-panel').getByRole('row')).toHaveCount(active.length + 1);
    calculationProof.push({ area: 'jobs', status: 'passed', records: active.length });
  });

  test('dispatch and exception counts reconcile with route and job source records', async ({ page }) => {
    await gotoReady(page, '/dispatch');
    const seed = await readPreviewState(page);
    const exceptions = seed.routes.filter(
      (route) => String(route.status).toLowerCase() === 'in_progress' || (route.planningWarnings?.length || 0) > 0,
    );
    const openExceptions = exceptions.filter((route) => String(route.status).toLowerCase() === 'in_progress').length;
    const activeDrivers = seed.drivers.filter((driver) =>
      ['active', 'available', 'en_route', 'on_route'].includes(String(driver.status || '').toLowerCase()),
    ).length;
    const jobsInProgress = seed.jobs.filter((job) => String(job.status || '').toLowerCase() === 'in_progress').length;

    await expect(page.getByTestId('dispatch-execution-summary')).toContainText('Live execution');
    await expect(page.getByTestId('dispatch-execution-summary')).toContainText(
      'Missing telemetry is never inferred',
    );
    await expect(page.getByText('Routes by Execution Priority', { exact: true }).locator('..')).toContainText(String(seed.routes.length));
    const executionCards = page.locator('[data-testid^="dispatch-route-card-"]');
    await expect(executionCards).toHaveCount(seed.routes.length);
    await expect(executionCards.first()).toHaveAttribute('data-execution-health', 'delayed');
    expect(Number(await executionCards.first().getAttribute('data-execution-variance'))).toBeGreaterThanOrEqual(15);
    await expect(page.getByTestId('dispatch-route-card-route-gamma-003')).toContainText('Progress0 / 1');
    await expect(page.getByText('On track', { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: /Awaiting data/i }).click();
    await expect(page.locator('[data-testid^="dispatch-route-card-"]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="dispatch-route-card-"]').first()).toHaveAttribute(
      'data-execution-health',
      'awaiting',
    );
    await page.getByTestId('dispatch-execution-summary').getByRole('button', { name: /^Delayed/i }).click();
    await expect(page.locator('[data-testid^="dispatch-route-card-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid^="dispatch-route-card-"]').first()).toHaveAttribute(
      'data-execution-health',
      'delayed',
    );
    await expect(page.getByText('Active drivers', { exact: true }).locator('..')).toContainText(`${activeDrivers} / ${seed.drivers.length}`);
    await expect(page.getByText('Jobs in progress', { exact: true }).locator('..')).toContainText(String(jobsInProgress));
    await expect(page.getByText(`Exceptions${openExceptions}`, { exact: true })).toBeVisible();

    await gotoReady(page, '/exceptions');
    const acknowledged = exceptions.length - openExceptions;
    await expect(page.getByRole('button', { name: `All ${exceptions.length}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: `Open ${openExceptions}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: `Acknowledged ${acknowledged}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resolved 0', exact: true })).toBeVisible();
    await expect(page.getByText(`${exceptions.length} visible`, { exact: true })).toBeVisible();
    calculationProof.push({ area: 'dispatch-and-exceptions', status: 'passed', routes: seed.routes.length });
  });

  test('tracking and proof-of-delivery totals reconcile with route stops', async ({ page }) => {
    await gotoReady(page, '/tracking');
    const seed = await readPreviewState(page);
    const hasCoordinate = (route: PreviewSeed['routes'][number]) => {
      const stops = [
        ...(route.optimizedStops || []),
        ...(Array.isArray(route.routeData?.route) ? route.routeData.route : []),
      ];
      return stops.some((value) => {
        if (!value || typeof value !== 'object') return false;
        const record = value as Record<string, unknown>;
        const location = record.location && typeof record.location === 'object'
          ? record.location as Record<string, unknown>
          : {};
        const latitude = Number(location.latitude ?? record.latitude ?? record.lat);
        const longitude = Number(location.longitude ?? record.longitude ?? record.lng);
        return Number.isFinite(latitude) && Number.isFinite(longitude);
      });
    };
    const liveRoutes = seed.routes.filter((route) => route.vehicleId && hasCoordinate(route));
    await expect(page.getByText('Vehicles reporting', { exact: true }).locator('..')).toContainText(String(liveRoutes.length));
    await expect(page.getByText('Newest recorded ping', { exact: true }).locator('..')).toContainText(/Just now|[1-5]\d?s ago|1m ago/);
    await expect(page.getByText('Fleet signal coverage · 60 min', { exact: true }).locator('..')).toContainText(`${liveRoutes.length}/${liveRoutes.length}`);
    await expect(page.getByText(/All vehicles reported within the hour. Some positions may be stale/)).toBeVisible();
    await expect(page.getByTestId('tracking-history-controls')).toContainText(/recorded history/i);
    await expect(page.getByRole('slider', { name: 'Replay position' })).toBeVisible();

    await gotoReady(page, '/pod');
    const podCount = seed.routes.reduce((sum, route) => sum + route.jobIds.length, 0);
    const pendingPodCount = seed.routes.filter((route) => route.jobIds.length > 0).length;
    const proofNotRequiredCount = podCount - pendingPodCount;
    const podTable = page.getByRole('table', { name: 'Proof of delivery queue' });
    await expect(page.getByText(`1 - ${podCount} of ${podCount} proof records`, { exact: true })).toBeVisible();
    await expect(podTable.locator('tbody tr').filter({ hasText: 'Not required' })).toHaveCount(proofNotRequiredCount);
    await expect(podTable.locator('tbody tr').filter({ hasText: 'Evidence pending' })).toHaveCount(pendingPodCount);
    await expect(podTable.locator('tbody tr').filter({ hasText: 'Evidence missing' })).toHaveCount(0);
    calculationProof.push({ area: 'tracking-and-pod', status: 'passed', records: podCount });
  });

  test('customer KPI totals reconcile with customer rows and job records', async ({ page }) => {
    await gotoReady(page, '/customers');
    const seed = await readPreviewState(page);
    const customerTable = page.getByRole('table');
    const customerRows = customerTable.getByRole('row');
    const rowCount = await customerRows.count() - 1;
    const completedJobs = seed.jobs.filter((job) =>
      ['completed', 'delivered'].includes(String(job.status || '').toLowerCase()),
    ).length;

    await expect(page.getByText('Completed Jobs', { exact: true }).locator('..')).toContainText(String(completedJobs));
    await expect(page.getByText('Customer Jobs', { exact: true }).locator('..')).toContainText(String(seed.jobs.length));
    await expect(page.getByText(`Customers${rowCount}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Showing 1 to ${rowCount} of ${rowCount} customers`, { exact: true })).toBeVisible();
    calculationProof.push({ area: 'customers', status: 'passed', records: rowCount });
  });

  test('job bulk actions enable from selection and produce the intended outcome', async ({ page }) => {
    const selectFirstJob = async () => {
      await page.getByRole('button', { name: 'List', exact: true }).click();
      const checkbox = page.getByTestId('jobs-table-panel').locator('tbody input[type="checkbox"]').first();
      await checkbox.check();
      await expect(page.getByTestId('jobs-bulk-bar')).toBeVisible();
    };

    await gotoReady(page, '/jobs');
    await selectFirstJob();
    const commandPanel = page.getByTestId('jobs-bulk-bar');
    await expect(commandPanel.getByRole('button', { name: 'Batch Assign' })).toBeEnabled();
    await commandPanel.getByRole('button', { name: 'Batch Assign' }).click();
    await expect(page).toHaveURL(/\/routing\?jobId=/);

    await gotoReady(page, '/jobs');
    await selectFirstJob();
    await commandPanel.getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Selected jobs archived from the operator queue.' })).toBeVisible();

    await gotoReady(page, '/jobs');
    await selectFirstJob();
    await commandPanel.getByRole('button', { name: 'Cancel Jobs' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Selected jobs marked cancelled.' })).toBeVisible();

    await gotoReady(page, '/jobs');
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await page.getByRole('row', { name: /^View job/ }).first().click();
    const viewCustomer = page.getByTestId('jobs-inspector').getByRole('button', { name: 'View customer' });
    await expect(viewCustomer).toBeEnabled();
    await viewCustomer.click();
    await expect(page).toHaveURL(/\/customers\?customerId=CUST-ROUTE-1001/);
    await expect(page.getByText('Jane & Sons Bakery', { exact: true }).first()).toBeVisible();

    conditionalControlProof.push({
      area: 'jobs',
      controls: ['Batch Assign', 'Archive', 'Cancel', 'View customer'],
      status: 'passed',
    });
  });

  test('exception acknowledgement enables for an open exception and persists in the queue state', async ({ page }) => {
    await gotoReady(page, '/exceptions');
    const openFilter = page.getByRole('button', { name: /^Open \d+$/ });
    await openFilter.click();
    await page.getByRole('button', { name: /Route is running behind planned arrival\./ }).click();
    const acknowledge = page.getByRole('button', { name: 'Acknowledge', exact: true });
    await expect(acknowledge).toBeEnabled();
    await acknowledge.click();
    await expect(acknowledge).toBeDisabled();
    await expect(page.getByText('Current state', { exact: true }).locator('..')).toContainText('ACKNOWLEDGED');
    conditionalControlProof.push({ area: 'exceptions', control: 'Acknowledge', status: 'passed' });
  });

  test('dispatch selection enables save, send, and a ready route dispatch with visible confirmation', async ({ page }) => {
    await gotoReady(page, '/dispatch');
    const cards = page.locator('[data-testid^="dispatch-route-card-"]');
    const routeSelectors = cards.getByRole('button', { name: /^Select / });
    await expect(routeSelectors.first()).toBeVisible();
    const routeCount = await routeSelectors.count();
    let selectedRoute = cards.filter({ has: page.getByRole('button', { name: /^Select /, pressed: true }) });
    let saved = false;
    for (let index = 0; index < routeCount; index += 1) {
      await routeSelectors.nth(index).focus();
      await page.keyboard.press('Enter');
      await expect(routeSelectors.nth(index)).toHaveAttribute('aria-pressed', 'true');
      const save = selectedRoute.getByRole('button', { name: 'Save', exact: true });
      if (await save.isEnabled()) {
        await save.click();
        saved = true;
        break;
      }
    }
    expect(saved).toBe(true);
    await expect(page.getByRole('alert').filter({ hasText: 'assignment saved.' })).toBeVisible();

    await page.getByLabel('Type message').fill('Launch proof dispatch update');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByText('Launch proof dispatch update', { exact: true })).toBeVisible();

    let dispatched = false;
    for (let index = 0; index < routeCount; index += 1) {
      await routeSelectors.nth(index).click();
      selectedRoute = cards.filter({ has: page.getByRole('button', { name: /^Select /, pressed: true }) });
      const dispatch = selectedRoute.getByRole('button', { name: 'Dispatch', exact: true });
      if (await dispatch.isEnabled()) {
        await dispatch.click();
        await expect(page.getByRole('alert').filter({ hasText: 'sent to the assigned driver.' })).toBeVisible();
        dispatched = true;
        break;
      }
    }
    expect(dispatched).toBe(true);
    conditionalControlProof.push({
      area: 'dispatch',
      controls: ['Select route', 'Save', 'Send', 'Dispatch'],
      status: 'passed',
    });
  });

  test('route-run lifecycle, stop actions, messaging, proof, and exception controls persist their outcomes', async ({ context, page }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const runModalAction = async (buttonTestId: string, dialogName: string, value: string) => {
      await page.getByTestId(buttonTestId).click();
      const dialog = page.getByRole('dialog', { name: dialogName });
      if (dialogName === 'Attach Proof') {
        await dialog.getByLabel('Proof file').setInputFiles({
          name: value, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% Trovan stop proof\n'),
        });
      } else {
        await dialog.getByLabel('Details').fill(value);
      }
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(dialog).toBeHidden();
    };

    await gotoReady(page, '/route-runs/route-alpha-001');
    await expect(page.getByTestId('route-run-detail-page')).toBeVisible();
    await expect(page.getByTestId('route-run-start-button')).toHaveCount(0);
    await loadStartedPreviewRoute(page, 'route-alpha-001');
    await expect(page.getByTestId('route-run-status-chip')).toHaveText('In progress');
    await expect(page.getByTestId('route-run-complete-button')).toHaveCount(0);
    await expect(page.getByTestId('route-run-stop-arrived-button-0')).toHaveCount(0);
    await expect(page.getByTestId('route-run-stop-card-0')).toContainText('ARRIVED');

    await page.getByTestId('route-run-stop-serviced-button-0').click();
    await expect(page.getByTestId('route-run-stop-card-0')).toContainText('SERVICED');
    await expect(page.getByTestId('route-run-stop-location-evidence-0')).toContainText(
      'Completion location verified',
    );
    await expect(page.getByTestId('route-run-stop-location-evidence-0')).toContainText(
      '82 m from the planned stop',
    );

    await expect(page.getByTestId('route-run-stop-card-0').getByRole('button', { name: 'Stop actions' })).toHaveCount(0);

    await runModalAction('route-run-stop-note-button-0', 'Add Stop Note', 'Gate code confirmed');
    await expect(page.getByTestId('route-run-stop-card-0')).toContainText('Latest note: Gate code confirmed');

    await runModalAction('route-run-stop-proof-button-0', 'Attach Proof', 'launch-audit.pdf');
    await expect(page.getByTestId('route-run-stop-card-0')).toContainText('launch-audit.pdf');
    const proofDownload = page.waitForEvent('download');
    await page.getByTestId('route-run-stop-card-0').getByRole('button', { name: 'Download proof' }).click();
    expect((await proofDownload).suggestedFilename()).toBe('launch-audit.pdf');

    await page.getByRole('button', { name: 'Copy tracking link', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Tracking link copied:' })).toBeVisible();
    await page.getByLabel('Message driver').fill('Route detail launch proof message');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByLabel('Message driver')).toHaveValue('', { timeout: 20_000 });
    await expect(page.getByRole('listitem').filter({ hasText: 'Route detail launch proof message' })).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'New exception', exact: true }).click();
    const exceptionDialog = page.getByRole('dialog', { name: 'Create Exception' });
    await exceptionDialog.getByLabel('Code').fill('AUDIT');
    await exceptionDialog.getByLabel('Message').fill('Route detail exception persisted');
    await exceptionDialog.getByRole('button', { name: 'Create exception', exact: true }).click();
    await expect(exceptionDialog).toBeHidden();
    await expect(page.getByText('Route detail exception persisted', { exact: true })).toBeVisible();

    await page.getByTestId('route-run-stop-arrived-button-1').click();
    await expect(page.getByTestId('route-run-stop-card-1')).toContainText('ARRIVED');
    await page.getByTestId('route-run-stop-card-1').getByRole('button', { name: 'Stop actions' }).click();
    await runModalAction('route-run-stop-fail-button-1', 'Fail Stop', 'Receiver was unavailable');
    await expect(page.getByTestId('route-run-stop-card-1')).toContainText('FAILED');
    await expect(page.getByTestId('route-run-status-chip')).toHaveText('Completed');

    await gotoReady(page, '/route-runs/route-gamma-003');
    await page.getByTestId('route-run-stop-card-0').getByRole('button', { name: 'Stop actions' }).click();
    await runModalAction('route-run-stop-reschedule-button-0', 'Reschedule Stop', 'Customer requested a later window');
    await expect(page.getByTestId('route-run-stop-card-0')).toContainText('RESCHEDULED');
    await expect(page.getByTestId('route-run-status-chip')).toHaveText('Completed');

    conditionalControlProof.push({
      area: 'route-run-detail',
      controls: ['Start blocked on unassigned route', 'Complete route blocked until terminal outcomes', 'Mark arrived', 'Mark serviced', 'Reschedule', 'Fail', 'Add note', 'Add proof', 'Download proof', 'Copy tracking link', 'Send message', 'Create exception'],
      status: 'passed',
    });
  });

  test('driver route workflow completes every proof stage, note, message, location, and both stops', async ({ context, page }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: 39.7392, longitude: -104.9903 });
    await gotoReady(page, '/driver/route-runs/route-alpha-001');
    const alreadyArrived = await loadStartedPreviewRoute(page, 'route-alpha-001');
    await expect(page.getByRole('heading', { name: 'Stop 1 of 2' })).toBeVisible();

    await page.getByRole('button', { name: 'Location', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Location shared with dispatch.' })).toBeVisible();

    await page.getByRole('button', { name: 'Open stop details' }).click();
    await expect(page.getByRole('heading', { name: 'Stop details' })).toBeVisible();
    await page.getByLabel('Driver note').fill('Driver launch proof note');
    await page.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Note saved.' })).toBeVisible();
    await page.getByRole('button', { name: 'Close stop details' }).click();

    await page.getByRole('button', { name: 'Open dispatch messages' }).click();
    await expect(page.getByRole('heading', { name: 'Dispatch messages' })).toBeVisible();
    await page.getByLabel('Message dispatch').fill('Driver launch proof message');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByText('Driver launch proof message', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close messages' }).click();

    if (!alreadyArrived) {
      await page.getByRole('button', { name: 'Arrive', exact: true }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'Arrival recorded.' })).toBeVisible();
    } else {
      await expect(page.getByRole('button', { name: 'Arrive', exact: true })).toHaveCount(0);
    }
    const bolChooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload BOL', exact: true }).click();
    const bolChooser = await bolChooserPromise;
    await bolChooser.setFiles({ name: 'launch-proof-bol.pdf', mimeType: 'application/pdf', buffer: Buffer.from('launch proof bol') });
    await expect(page.getByRole('alert').filter({ hasText: 'BOL uploaded.' })).toBeVisible();
    await page.getByRole('button', { name: 'No documents needed', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Documents marked not needed.' })).toBeVisible();
    await page.getByRole('button', { name: 'Depart', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Stop 2 of 2' })).toBeVisible();

    await page.getByRole('button', { name: 'Arrive', exact: true }).click();
    await page.getByRole('button', { name: 'Capture signature', exact: true }).click();
    const signatureDialog = page.getByRole('dialog', { name: 'Capture signature' });
    await signatureDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Capture signature', exact: true }).click();
    await signatureDialog.getByLabel('Signer name').fill('Launch Proof Receiver');
    const canvas = signatureDialog.getByLabel('Signature canvas');
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();
    await page.mouse.move((box?.x || 0) + 40, (box?.y || 0) + 80);
    await page.mouse.down();
    await page.mouse.move((box?.x || 0) + 180, (box?.y || 0) + 120, { steps: 6 });
    await page.mouse.up();
    await signatureDialog.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(signatureDialog.getByRole('button', { name: 'Accept signature', exact: true })).toBeDisabled();
    await page.mouse.move((box?.x || 0) + 55, (box?.y || 0) + 95);
    await page.mouse.down();
    await page.mouse.move((box?.x || 0) + 210, (box?.y || 0) + 105, { steps: 8 });
    await page.mouse.up();
    await signatureDialog.getByRole('button', { name: 'Accept signature', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Signature captured.' })).toBeVisible();

    await page.getByRole('button', { name: 'No BOL needed', exact: true }).click();
    const documentChooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload document', exact: true }).click();
    const documentChooser = await documentChooserPromise;
    await documentChooser.setFiles({ name: 'launch-proof-document.pdf', mimeType: 'application/pdf', buffer: Buffer.from('launch proof document') });
    await expect(page.getByRole('alert').filter({ hasText: 'Document uploaded.' })).toBeVisible();
    await page.getByRole('button', { name: 'Depart', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Route complete' })).toBeVisible();
    await expect(page.getByText('2/2 complete', { exact: true })).toBeVisible();

    conditionalControlProof.push({
      area: 'driver-route-run',
      controls: ['Location', 'Open/close stop details', 'Save note', 'Open/close messages', 'Send message', 'Arrive', 'Upload BOL', 'No documents needed', 'Depart', 'Capture/cancel/clear/accept signature', 'No BOL needed', 'Upload document'],
      status: 'passed',
    });
  });

  test('settings state-dependent administration controls have honest outcomes', async ({ page }) => {
    await gotoReady(page, '/settings');
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const createOrganization = page.getByRole('button', { name: 'Create organization' });
    await expect(createOrganization).toBeDisabled();
    await page.getByLabel('Organization name').fill(`Launch proof org ${unique}`);
    await page.getByLabel('Slug').fill(`launch-proof-${unique}`);
    await expect(createOrganization).toBeEnabled();
    await createOrganization.click();
    await expect(page.getByRole('alert').filter({ hasText: 'Organization created.' })).toBeVisible();
    conditionalControlProof.push({ area: 'settings', control: 'Create organization', status: 'passed' });

    await page.getByRole('button', { name: /^Brand & Notifications/i }).click();
    await expect(page.getByLabel('SMS delivery')).toBeDisabled();
    await page.getByLabel('Send on-the-way email this many minutes before ETA').fill('45');
    await page.getByLabel('Completion location review threshold (meters)').fill('300');
    await page.getByLabel('Delivery failed or needs attention').uncheck();
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Organization settings saved.' })).toBeVisible();
    await expect(page.getByLabel('Send on-the-way email this many minutes before ETA')).toHaveValue('45');
    await expect(page.getByLabel('Completion location review threshold (meters)')).toHaveValue('300');
    conditionalControlProof.push({
      area: 'settings',
      controls: ['Notification timing', 'Previous-stop gate', 'Completion variance threshold'],
      status: 'passed',
    });

    await page.getByRole('button', { name: /^Integrations API keys/i }).click();
    await expect(page.getByText('API keys', { exact: true })).toBeVisible();
    const createApiKey = page.getByRole('button', { name: 'Create API key' });
    await expect(createApiKey).toBeDisabled();
    await page.getByLabel('Key name').fill(`Launch proof ${unique}`);
    await expect(createApiKey).toBeEnabled();
    await createApiKey.click();
    await expect(page.getByRole('alert').filter({ hasText: 'API key created. Copy the secret now.' })).toBeVisible();
    const keyItem = page.getByRole('listitem').filter({ hasText: `Launch proof ${unique}` });
    await expect(keyItem).toBeVisible();
    await keyItem.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'API key revoked.' })).toBeVisible();

    const createWebhook = page.getByRole('button', { name: 'Create webhook' });
    await expect(createWebhook).toBeDisabled();
    await page.getByLabel('Webhook name').fill(`Launch hook ${unique}`);
    await page.getByLabel('Webhook URL').fill('https://example.com/trovan-launch-proof');
    await expect(createWebhook).toBeEnabled();
    await createWebhook.click();
    await expect(page.getByRole('alert').filter({ hasText: 'Webhook endpoint created. Copy the signing secret now.' })).toBeVisible();
    const webhookItem = page.getByRole('listitem').filter({ hasText: `Launch hook ${unique}` });
    await webhookItem.getByRole('button', { name: 'Pause' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Webhook paused.' })).toBeVisible();
    await webhookItem.getByRole('button', { name: 'Rotate' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Webhook signing secret rotated.' })).toBeVisible();

    await page.getByRole('button', { name: /^Team Members/i }).click();
    const sendInvitation = page.getByRole('button', { name: 'Record invitation' });
    await expect(sendInvitation).toBeDisabled();
    const invitationEmail = `launch-proof-${unique}@example.com`;
    await page.getByLabel('Email', { exact: true }).fill(invitationEmail);
    await sendInvitation.click();
    await expect(page.getByRole('alert').filter({ hasText: /local record only.*no email was sent/i })).toBeVisible();
    const invitationItem = page.getByRole('listitem').filter({ hasText: invitationEmail });
    await expect(invitationItem).toBeVisible();
    await invitationItem.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Invitation record revoked in Trovan.' })).toBeVisible();
    conditionalControlProof.push({
      area: 'settings',
      controls: ['Create API key', 'Revoke key', 'Create webhook', 'Pause webhook', 'Rotate webhook', 'Record invitation', 'Revoke invitation record'],
      status: 'passed',
    });
  });
});
