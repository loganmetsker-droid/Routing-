import { test } from '@playwright/test';
import { readHostedWorkosConfig } from '../scripts/hosted-workos-config.mjs';
import { exerciseHostedStaffWorkos } from './helpers/hosted-staff-workos';
import { closeCredentialContext, newHostedWorkosContext } from './helpers/hosted-workos';

// This disposable provider login must never appear in test artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const config = readHostedWorkosConfig(process.env, 'staff');

test.describe('hosted staff WorkOS session boundary', () => {
  test.setTimeout(300_000);
  test.describe.configure({ retries: 0 });
  test.skip(!config, 'Requires explicit staff, customer, backend and staff AuthKit origins plus disposable test credentials.');

  test('real staff sign-in and sign-out work; customer, driver and revoked sessions are denied', async ({ browser }) => {
    if (!config?.customerToken || !config.driverToken) throw new Error('Hosted staff WorkOS inputs are required');
    const context = await newHostedWorkosContext(browser, config.accessCookies);
    try {
      await exerciseHostedStaffWorkos(await context.newPage(), context.request, {
        ...config, customerToken: config.customerToken, driverToken: config.driverToken,
      }, () => test.info().annotations.push({
        type: 'cleanup-required',
        description: 'Revocation of the disposable staging staff login could not be confirmed.',
      }));
    } finally {
      await closeCredentialContext(context).catch(() => { throw new Error('Credential-bearing staff browser context failed to close'); });
    }
  });
});
