import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { checkPersistenceBackend, getCaseJson, readPersistenceCase, requirePersistenceActor } from '../scripts/hosted-fleet-cases.mjs';
import { correlation, h04Scope, recordH04Result, vehicleRef } from '../scripts/hosted-h04-receipt.mjs';
import { closeCredentialContext, completeWorkosLogin, confirmDisposableLogout, pinnedStagingRequest, requirePageOrigin } from './helpers/hosted-workos';

test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });
test.describe.configure({ retries: 0 });
const selected = readPersistenceCase(process.env);
type Config = NonNullable<typeof selected>;
const confirmedId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('The write receipt did not contain a verifiable record ID');
  }
  return value;
};

async function openContext(browser: Browser, config: Config) {
  const context = await browser.newContext({ baseURL: config.frontendOrigin, serviceWorkers: 'block' });
  try {
    if (config.mode === 'hosted' && config.accessCookies) await context.addCookies(config.accessCookies);
    // A misbuilt customer app pointing at an unexpected backend must never
    // send audit writes there. The hosted AuthKit login may submit only to its
    // approved identity origin (and WorkOS's API); local requests stay local.
    const approved = new Set([config.frontendOrigin, config.backendOrigin]);
    if (config.mode === 'hosted') { approved.add(config.authOrigin); approved.add('https://api.workos.com'); }
    await context.route('**/*', route => {
      const { origin } = new URL(route.request().url());
      const staticAsset = ['image', 'font', 'stylesheet', 'script'].includes(route.request().resourceType());
      return approved.has(origin) || (config.mode === 'hosted' && staticAsset && route.request().method() === 'GET' &&
        !route.request().headers().authorization)
        ? route.continue() : route.abort();
    });
    return context;
  } catch {
    await closeCredentialContext(context);
    throw new Error('Could not initialize the isolated persistence context');
  }
}

async function login(page: Page, config: Config, issued: Map<string, BrowserContext>) {
  await checkPersistenceBackend(page.request, config);
  if (config.mode === 'hosted') {
    const token = await completeWorkosLogin(page, config);
    issued.set(token, page.context());
    const user = await getCaseJson(page.request, config.backendOrigin + '/api/auth/me', { Authorization: 'Bearer ' + token });
    return requirePersistenceActor(user, config.expectedOrganizationId);
  }
  await page.goto('/login');
  requirePageOrigin(page, config.frontendOrigin);
  await page.getByTestId('login-email').fill(config.email);
  await page.getByTestId('login-password').fill(config.password);
  await page.getByTestId('login-submit').click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  return null;
}

async function findCustomer(page: Page, customerName: string) {
  await page.goto('/customers');
  await expect(page.getByTestId('customers-page')).toBeVisible();
  await page.getByPlaceholder('Search customers...').fill(customerName);
  const row = page.getByRole('row').filter({ hasText: customerName });
  await expect(row).toHaveCount(1);
  await row.click();
  return row;
}

test('live core entity data survives reload, sign-out/sign-in, and a fresh browser context', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  test.skip(!selected, 'Requires an isolated local database or the approved, protected synthetic fleet.');
  if (!selected) throw new Error('Missing persistence case inputs');
  const config = selected;
  const contexts: BrowserContext[] = [];
  const issued = new Map<string, BrowserContext>();
  const makePage = async () => {
    const context = await openContext(browser, config);
    contexts.push(context);
    return context.newPage();
  };
  const ciReceipt = config.mode === 'hosted' && process.env.TROVAN_H04_CI_RECEIPT === 'true';
  const uniqueSuffix = ciReceipt ? correlation(h04Scope(process.env)) : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const vehicleKey = vehicleRef(uniqueSuffix);
  const customerName = `Launch Audit Customer ${uniqueSuffix}`;
  const updatedNote = `Persistence verified ${uniqueSuffix}`;
  const driverName = `Launch Driver ${uniqueSuffix}`;
  const vehicleModel = `Audit Van ${uniqueSuffix}`;
  const vehicleName = `Launch ${vehicleModel}`;
  const jobCustomerName = `Launch Job ${uniqueSuffix}`;
  const proof: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    environment: config.mode,
    releaseSha: config.releaseSha ?? null,
    syntheticRun: uniqueSuffix,
    checkpoints: [],
  };
  const checkpoints = proof.checkpoints as Array<Record<string, unknown>>;

  // Persist partial progress on failures so an operator can reconcile the
  // synthetic fixture without rerunning or bulk deleting unknown records.
  let finished = false;
  try {
    const page = await makePage();
    const firstActor = await login(page, config, issued);
    checkpoints.push({ checkpoint: 'authenticated-live-session', status: 'passed' });

    await page.goto('/customers');
    await page.getByRole('button', { name: 'Add Customer', exact: true }).click();
    const createDialog = page.getByRole('dialog', { name: 'Add Customer' });
    await createDialog.getByLabel('Customer name').fill(customerName);
    await createDialog.getByLabel('Business name').fill('Launch Audit');
    await createDialog.getByLabel('Phone').fill('312-555-0199');
    await createDialog.getByLabel('Email').fill(`audit-${uniqueSuffix}@example.test`);
    await createDialog.getByLabel('Default address').fill('100 Persistence Way, Chicago, IL');
    await createDialog.getByLabel('Notes').fill('Created by the launch persistence audit.');

    const createResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === config.backendOrigin + '/api/customers',
    );
    await createDialog.getByRole('button', { name: 'Save Customer' }).click();
    const createResponse = await createResponsePromise;
    expect(createResponse.ok()).toBeTruthy();
    const createPayload = await createResponse.json();
    const customerId = confirmedId(createPayload?.data?.customer?.id);
    await expect(page.getByText('Customer created.')).toBeVisible();
    checkpoints.push({
      checkpoint: 'create-through-ui-and-api',
      status: 'passed',
      responseStatus: createResponse.status(),
      customerId,
    });

    await findCustomer(page, customerName);
    await page.getByRole('button', { name: 'Edit customer', exact: true }).click();
    const editDialog = page.getByRole('dialog', { name: 'Edit Customer' });
    await editDialog.getByLabel('Notes').fill(updatedNote);
    const updateResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        response.url() === config.backendOrigin + `/api/customers/${customerId}`,
    );
    await editDialog.getByRole('button', { name: 'Save Customer' }).click();
    const updateResponse = await updateResponsePromise;
    expect(updateResponse.ok()).toBeTruthy();
    await expect(page.getByText('Customer updated.')).toBeVisible();
    checkpoints.push({
      checkpoint: 'update-through-ui-and-api',
      status: 'passed',
      responseStatus: updateResponse.status(),
    });

    await page.goto('/drivers');
    await page.getByRole('button', { name: 'Add Driver', exact: true }).click();
    const driverDialog = page.getByRole('dialog', { name: 'Add Driver' });
    await driverDialog.getByLabel('First name').fill('Launch');
    await driverDialog.getByLabel('Last name').fill(`Driver ${uniqueSuffix}`);
    await driverDialog.getByLabel('Email').fill(`driver-${uniqueSuffix}@example.test`);
    await driverDialog.getByLabel('Phone').fill('312-555-0188');
    await driverDialog.getByLabel('License number').fill(`AUDIT-${uniqueSuffix}`);
    const driverResponsePromise = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url() === config.backendOrigin + '/api/drivers',
    );
    await driverDialog.getByRole('button', { name: 'Save Driver' }).click();
    const driverResponse = await driverResponsePromise;
    expect(driverResponse.ok()).toBeTruthy();
    const driverPayload = await driverResponse.json();
    const driverId = confirmedId(driverPayload?.data?.driver?.id);
    await expect(page.getByText(driverName, { exact: true }).first()).toBeVisible();
    checkpoints.push({ checkpoint: 'driver-create-through-ui-and-api', status: 'passed', responseStatus: driverResponse.status(), driverId });

    await page.goto('/vehicles');
    await page.getByRole('button', { name: 'Add Vehicle', exact: true }).click();
    const vehicleDialog = page.getByRole('dialog', { name: 'Add Vehicle' });
    await vehicleDialog.getByLabel('Make').fill('Launch');
    await vehicleDialog.getByLabel('Model').fill(vehicleModel);
    await vehicleDialog.getByLabel('Year').fill('2026');
    await vehicleDialog.getByLabel('License plate').fill('LA' + vehicleKey.slice(0, 10));
    await vehicleDialog.getByLabel('VIN').fill('TST' + vehicleKey.slice(0, 14));
    await vehicleDialog.getByLabel('Payload capacity (lb)', { exact: true }).fill('2400');
    const vehicleResponsePromise = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url() === config.backendOrigin + '/api/vehicles',
    );
    await vehicleDialog.getByRole('button', { name: 'Save Vehicle' }).click();
    const vehicleResponse = await vehicleResponsePromise;
    expect(vehicleResponse.ok()).toBeTruthy();
    const vehiclePayload = await vehicleResponse.json();
    const vehicleId = confirmedId(vehiclePayload?.data?.vehicle?.id);
    await expect(page.getByText(vehicleName, { exact: true }).first()).toBeVisible();
    checkpoints.push({ checkpoint: 'vehicle-create-through-ui-and-api', status: 'passed', responseStatus: vehicleResponse.status(), vehicleId });

    await page.goto('/jobs');
    await page.getByRole('button', { name: 'New Job', exact: true }).click();
    const jobDialog = page.getByRole('dialog', { name: 'Create Job' });
    await jobDialog.getByRole('combobox', { name: 'Customer', exact: true }).click();
    await page.getByRole('option', { name: customerName, exact: true }).click();
    await jobDialog.getByLabel('Customer name').fill(jobCustomerName);
    await jobDialog.getByLabel('Delivery address').fill('200 Durable Data Ave, Chicago, IL');
    await jobDialog.getByLabel('Pickup address').fill('100 Persistence Way, Chicago, IL');
    const jobResponsePromise = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url() === config.backendOrigin + '/api/jobs',
    );
    await jobDialog.getByRole('button', { name: 'Create Job' }).click();
    const jobResponse = await jobResponsePromise;
    expect(jobResponse.ok()).toBeTruthy();
    const jobPayload = await jobResponse.json();
    const jobId = confirmedId(jobPayload?.data?.job?.id);
    await expect(page.getByRole('alert').filter({ hasText: 'Job added with routing constraints and readiness context.' })).toBeVisible();
    checkpoints.push({ checkpoint: 'job-create-through-ui-and-api', status: 'passed', responseStatus: jobResponse.status(), jobId });

    await page.reload();
    await findCustomer(page, customerName);
    await expect(page.getByText(updatedNote).first()).toBeVisible();
    await page.goto('/drivers');
    await page.getByPlaceholder('Search drivers...').fill(driverName);
    await expect(page.getByRole('row').filter({ hasText: driverName })).toHaveCount(1);
    await page.goto('/vehicles');
    await expect(page.getByText(vehicleName, { exact: true }).first()).toBeVisible();
    await page.goto('/jobs');
    await page.getByPlaceholder('Search jobs, customers, addresses...').fill(jobCustomerName);
    await expect(page.getByRole('button', { name: 'View job ' + jobId, exact: true })).toContainText(jobCustomerName);
    checkpoints.push({ checkpoint: 'browser-reload-all-core-entities', status: 'passed' });

    await page.getByRole('button', { name: /Open account menu for/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.waitForURL(url => url.origin === config.frontendOrigin && url.pathname === '/login');
    expect(await page.evaluate(() => Boolean(window.localStorage.getItem('authToken')))).toBe(false);
    checkpoints.push({ checkpoint: 'sign-out-clears-session', status: 'passed' });

    const secondActor = await login(page, config, issued);
    if (firstActor) {
      expect(secondActor?.id === firstActor.id).toBe(true);
      expect(secondActor?.sessionId !== firstActor.sessionId).toBe(true);
    }
    await findCustomer(page, customerName);
    await expect(page.getByText(updatedNote).first()).toBeVisible();
    checkpoints.push({ checkpoint: 'sign-out-sign-in-round-trip', status: 'passed' });

    const freshPage = await makePage();
    const freshActor = await login(freshPage, config, issued);
    if (firstActor && secondActor) {
      expect(freshActor?.id === firstActor.id).toBe(true);
      expect(new Set([firstActor.sessionId, secondActor.sessionId, freshActor?.sessionId]).size).toBe(3);
    }
    await findCustomer(freshPage, customerName);
    await expect(freshPage.getByText(updatedNote).first()).toBeVisible();
    requirePageOrigin(freshPage, config.frontendOrigin);
    const token = await freshPage.evaluate(() => window.localStorage.getItem('authToken'));
    expect(Boolean(token)).toBe(true);
    for (const [entity, id] of [['customer', customerId], ['driver', driverId], ['vehicle', vehicleId], ['job', jobId]] as const) {
      const body = await getCaseJson(freshPage.request, config.backendOrigin + '/api/' + entity + 's/' + encodeURIComponent(id!), {
        Authorization: 'Bearer ' + token,
      });
      expect(body.data?.[entity]?.id === id).toBe(true);
    }
    checkpoints.push({
      checkpoint: 'fresh-browser-context-and-api-read-all-core-entities',
      status: 'passed',
      verifiedEntityCount: 4,
    });
    finished = true;
  } catch (error) {
    if (config.mode === 'local') throw error;
    throw new Error('Protected persistence failed; see the last confirmed synthetic checkpoint. Reconcile before any retry.');
  } finally {
    let revoked = true;
    // Only the logins created in this case, never a supplied dispatcher,
    // driver or another operator session. A closed tab is not revocation.
    for (const [token, context] of issued) {
      const request = pinnedStagingRequest(context.request, config.backendOrigin);
      if (!await confirmDisposableLogout(request, config.backendOrigin, token)) revoked = false;
    }
    const closed = await Promise.allSettled(contexts.map(closeCredentialContext));
    const cleanupOk = revoked && closed.every(result => result.status === 'fulfilled');
    if (ciReceipt) recordH04Result(process.env, finished && cleanupOk ? 'passed' : 'incomplete', checkpoints);
    const path = test.info().outputPath('persistence-proof.json');
    await writeFile(path, JSON.stringify({ ...proof, status: finished && cleanupOk ? 'passed' : 'incomplete' }, null, 2) + '\n',
      { mode: 0o600 });
    await test.info().attach('persistence-proof', { contentType: 'application/json', path });
    if (!cleanupOk) throw new Error('A synthetic persistence login or browser context could not be closed; reconcile before retry');
  }
});
