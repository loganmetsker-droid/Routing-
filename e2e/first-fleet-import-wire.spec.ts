import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

type FixtureJob = {
  id: string;
  customerName: string;
  deliveryLocation: { lat: number; lng: number };
};

const envelope = (data: object) => ({
  data,
  meta: { request_id: 'synthetic-import', timestamp: '2030-01-02T15:00:00.000Z', warnings: [] },
  error: null,
});

async function openJobs(context: BrowserContext, page: Page, token: string, list: () => FixtureJob[]) {
  await context.route('**/api/auth/me', route => route.fulfill({ json: envelope({ user: {
    id: 'synthetic-import-user', role: 'dispatcher', roles: ['DISPATCHER'], organizationId: 'synthetic-import-org',
  } }) }));
  await context.route('**/api/customers', route => route.fulfill({ json: envelope({ items: [], total: 0 }) }));
  const reads: Array<{ auth?: string; jobs: FixtureJob[] }> = [];
  await context.route('**/api/jobs', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const jobs = list().slice();
    reads.push({ auth: route.request().headers().authorization, jobs });
    await route.fulfill({ json: envelope({ items: jobs, total: jobs.length }) });
  });
  await preparePreviewSession(page, { role: 'dispatcher', authToken: token });
  await page.goto('/jobs?dataMode=live&layout=list');
  await expect(page.getByTestId('jobs-page')).toBeVisible();
  return reads;
}

async function selectFile(page: Page) {
  await page.getByRole('button', { name: 'Import CSV', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Import Jobs', exact: true });
  await page.locator('input[type="file"]').setInputFiles(resolve('e2e/fixtures/first-fleet-jobs.csv'));
  await expect(dialog.getByText(/2 rows ready/)).toBeVisible();
  return dialog;
}

function savedJob(payload: Omit<FixtureJob, 'id'>, index: number): FixtureJob {
  return { ...payload, id: `synthetic-receipt-${index}` };
}

test('confirms both create receipts in a fresh read and a separate synthetic session', async ({ page, browser }) => {
  const saved: FixtureJob[] = [];
  const reads = await openJobs(page.context(), page, 'synthetic-import-write', () => saved);
  await page.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    expect(route.request().headers().authorization).toBe('Bearer synthetic-import-write');
    const job = savedJob(route.request().postDataJSON(), saved.length + 1);
    saved.push(job);
    await route.fulfill({ status: 201, json: envelope({ job }) });
  });
  const dialog = await selectFile(page);
  await dialog.getByRole('button', { name: 'Import jobs', exact: true }).press('Enter');
  await expect(page.getByText('Imported 2 jobs into the operator queue.')).toBeVisible();
  expect(reads.at(-1)?.jobs.map(job => job.id)).toEqual(['synthetic-receipt-1', 'synthetic-receipt-2']);
  expect(saved.map(job => job.deliveryLocation)).toEqual([
    { lat: 39.1068, lng: -94.5704 },
    { lat: 39.0839, lng: -94.5854 },
  ]);
  const fresh = await browser.newContext();
  try {
    const reader = await fresh.newPage();
    const freshReads = await openJobs(fresh, reader, 'synthetic-import-read', () => saved);
    await expect(reader.getByText('Synthetic Stop Two', { exact: true })).toBeVisible();
    expect(freshReads[0]).toMatchObject({ auth: 'Bearer synthetic-import-read', jobs: saved });
  } finally {
    await fresh.close();
  }
});

for (const [name, width, height] of [
  ['desktop', 1440, 960], ['tablet', 820, 1024], ['mobile', 390, 844], ['mobile-dark', 390, 844],
] as const) {
  test(`a lost first receipt requires reconciliation at ${name} size`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const saved: FixtureJob[] = [];
    let attempts = 0;
    let releasePost!: () => void;
    const waitForUserCheck = new Promise<void>(resolvePost => { releasePost = resolvePost; });
    await openJobs(page.context(), page, 'synthetic-import-write', () => saved);
    if (name.endsWith('dark')) await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await page.route('**/api/jobs', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      attempts++;
      saved.push(savedJob(route.request().postDataJSON(), attempts));
      await waitForUserCheck;
      await route.fulfill({ status: 503, json: { message: 'Synthetic response lost after save' } });
    });
    const dialog = await selectFile(page);
    await dialog.getByRole('button', { name: 'Import jobs', exact: true }).press('Enter');
    try {
      await expect.poll(() => attempts).toBe(1);
      await expect(dialog.getByRole('button', { name: 'Choose file' })).toBeDisabled({ timeout: 3000 });
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
    } finally {
      releasePost();
    }
    await expect(dialog.getByRole('alert').filter({ hasText: /may have saved row 1/i })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Review Jobs', exact: true })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Choose file' })).toHaveCount(0);
    await expect(page.locator('.MuiDialog-container')).toHaveCSS('opacity', '1');
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.screenshot({ path: info.outputPath(`import-reconcile-${name}.png`) });
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Synthetic Stop One', { exact: true })).toBeVisible();
    await expect(page.getByText('Synthetic Stop Two', { exact: true })).toHaveCount(0);
    expect(attempts).toBe(1);
  });
}

test('does not claim success when acknowledged IDs are absent from the fresh Jobs list', async ({ page }) => {
  let attempted = 0;
  await openJobs(page.context(), page, 'synthetic-import-write', () => []);
  await page.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const job = savedJob(route.request().postDataJSON(), ++attempted);
    await route.fulfill({ status: 201, json: envelope({ job }) });
  });
  const dialog = await selectFile(page);
  await dialog.getByRole('button', { name: 'Import jobs', exact: true }).press('Enter');
  await expect(dialog.getByRole('alert').filter({ hasText: /fresh Jobs read could not confirm/i })).toBeVisible();
  await expect(page.getByText(/imported 2 jobs into/i)).toHaveCount(0);
  expect(attempted).toBe(2);
});

for (const secondReceipt of ['duplicate', 'rejected'] as const) {
  test(`a ${secondReceipt} second receipt requires review and does not resubmit the first row`, async ({ page }) => {
    const saved: FixtureJob[] = [];
    let attempts = 0;
    await openJobs(page.context(), page, 'synthetic-import-write', () => saved);
    await page.route('**/api/jobs', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      if (++attempts === 2) {
        return secondReceipt === 'duplicate'
          ? route.fulfill({ status: 201, json: envelope({ job: saved[0] }) })
          : route.fulfill({ status: 400, json: { message: 'Synthetic rejection' } });
      }
      const job = savedJob(route.request().postDataJSON(), attempts);
      saved.push(job);
      await route.fulfill({ status: 201, json: envelope({ job }) });
    });
    const dialog = await selectFile(page);
    await dialog.getByRole('button', { name: 'Import jobs', exact: true }).press('Enter');
    await expect(dialog.getByRole('alert')).toContainText(secondReceipt === 'duplicate'
      ? 'The server may have saved row 2'
      : 'The server acknowledged 1 of 2 rows');
    await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toHaveCount(0);
    expect(attempts).toBe(2);
    expect(saved).toHaveLength(1);
  });
}

test('keeps the file ready when the first write is explicitly rejected before save', async ({ page }) => {
  const saved: FixtureJob[] = [];
  let attempts = 0;
  await openJobs(page.context(), page, 'synthetic-import-write', () => saved);
  await page.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (++attempts === 1) return route.fulfill({ status: 400, json: {
      ...envelope({}), data: null,
      error: { code: 'Bad Request', message: 'Time window end must be after time window start' },
    } });
    const job = savedJob(route.request().postDataJSON(), saved.length + 1);
    saved.push(job);
    await route.fulfill({ status: 201, json: envelope({ job }) });
  });
  const dialog = await selectFile(page);
  const submit = dialog.getByRole('button', { name: 'Import jobs', exact: true });
  await submit.press('Enter');
  await expect(dialog.getByText('Time window end must be after time window start')).toBeVisible();
  await expect(submit).toBeEnabled();
  expect(saved).toHaveLength(0);
  await submit.press('Enter');
  await expect(page.getByText('Imported 2 jobs into the operator queue.')).toBeVisible();
  expect(attempts).toBe(3);
  expect(saved).toHaveLength(2);
});
