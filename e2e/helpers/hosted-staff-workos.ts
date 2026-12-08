import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { requireStaffOrganizationPage } from '../../scripts/staging-smoke-contracts.mjs';
import { completeWorkosLogin, pinnedStagingRequest, requireHttpsOrigin, requirePageOrigin } from './hosted-workos';

type HostedStaffConfig = {
  frontendOrigin: string;
  backendOrigin: string;
  authOrigin: string;
  email: string;
  password: string;
  customerToken: string;
  driverToken: string;
};

// WorkosService constructs both SDK clients with the SDK's default API host.
function isWorkosLogoutUrl(value: unknown, frontendOrigin: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const returnTo = new URL(url.searchParams.get('return_to') || '');
    return url.origin === 'https://api.workos.com' &&
      url.pathname === '/user_management/sessions/logout' && !url.username && !url.password &&
      Boolean(url.searchParams.get('session_id')) && returnTo.origin === frontendOrigin &&
      !returnTo.username && !returnTo.password && ['/', '/login'].includes(returnTo.pathname);
  } catch { return false; }
}

export async function exerciseHostedStaffWorkos(
  page: Page, rawRequest: APIRequestContext, config: HostedStaffConfig,
  onUnconfirmedCleanup: () => void,
) {
  const backendOrigin = requireHttpsOrigin(config.backendOrigin, 'LAUNCH_AUDIT_API_URL');
  const frontendOrigin = requireHttpsOrigin(config.frontendOrigin, 'STAFF_FRONTEND_URL');
  const request = pinnedStagingRequest(rawRequest, backendOrigin);
  const organizationsUrl = `${backendOrigin}/api/staff/organizations`;
  const logoutUrl = `${backendOrigin}/api/auth/staff/logout`;
  const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
  let token: string | undefined;
  let revoked = false;
  let stage = 'WorkOS sign-in';

  try {
    token = await completeWorkosLogin(page, config, 'staff');
    stage = 'staff organization readback';
    const organizationsResponse = await request.get(organizationsUrl, auth(token));
    expect(organizationsResponse.status()).toBe(200);
    requireStaffOrganizationPage(await organizationsResponse.json(), organizationsResponse.headers()['cache-control']);

    for (const [role, fixture] of [['customer', config.customerToken], ['driver', config.driverToken]]) {
      stage = `${role} denial`;
      const denied = await request.get(organizationsUrl, auth(fixture));
      expect(denied.status()).toBe(403);
    }

    stage = 'staff sign-out and browser return';
    // Start both promises together so a click/response failure cannot leave an
    // unhandled Playwright wait (which could print a credential-bearing URL).
    const [logout, providerLogout] = await Promise.all([
      page.waitForResponse(response => response.url() === logoutUrl &&
        response.request().method() === 'POST', { timeout: 30_000 }),
      page.waitForResponse(response => response.request().isNavigationRequest() &&
        isWorkosLogoutUrl(response.url(), frontendOrigin), { timeout: 45_000 }),
      page.getByRole('button', { name: 'Sign out', exact: true }).click({ timeout: 20_000 }),
    ]);
    // Read status only: a navigation can discard the old response body, and
    // the provider response already proves the browser used the logout link.
    stage = 'staff logout API result';
    expect([200, 201]).toContain(logout.status());
    stage = 'WorkOS logout navigation result';
    expect(providerLogout.status() >= 200 && providerLogout.status() < 400).toBe(true);
    stage = 'signed-out staff browser return';
    await page.waitForURL(url => url.origin === frontendOrigin && ['/', '/login'].includes(url.pathname), { timeout: 45_000 });
    await expect(page.getByRole('button', { name: 'Sign in with WorkOS', exact: true })).toBeVisible({ timeout: 20_000 });
    requirePageOrigin(page, frontendOrigin);
    expect(await page.evaluate(() => Boolean(localStorage.getItem('authToken')))).toBe(false);

    stage = 'old staff session denial';
    const denied = await request.get(organizationsUrl, auth(token));
    expect(denied.status()).toBe(401);
    revoked = true;
  } catch {
    // Fail with the named gate, not response bodies, tokens or callback URLs.
    throw new Error(`Hosted staff WorkOS failed at ${stage}; credential-bearing diagnostics are suppressed`);
  } finally {
    if (token && !revoked) {
      try {
        // Best-effort cleanup of this disposable login only; never use a
        // provider-admin key or attempt to clean up a customer/driver fixture.
        await request.post(logoutUrl, auth(token));
        const denied = await request.get(organizationsUrl, auth(token));
        revoked = denied.status() === 401;
      } catch { /* Cleanup is unconfirmed. */ }
      if (!revoked) onUnconfirmedCleanup();
    }
  }
}
