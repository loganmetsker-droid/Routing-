import { expect, type Page, type APIRequestContext, type Browser, type BrowserContext } from '@playwright/test';
import { requireHttpsOrigin } from '../../scripts/hosted-workos-config.mjs';
import { requireApplicationDenial } from '../../scripts/hosted-fleet-cases.mjs';

export { requireHttpsOrigin };

export async function newHostedWorkosContext(
  browser: Browser, accessCookies?: Parameters<BrowserContext['addCookies']>[0],
) {
  const context = await browser.newContext();
  if (!accessCookies) return context;
  try {
    // Install host-only edge cookies in an otherwise empty context. Never
    // install provider cookies, auth storage, or global request headers.
    await context.addCookies(accessCookies);
    return context;
  } catch {
    await context.close().catch(() => {});
    throw new Error('Could not install staging Access cookies; credential-bearing diagnostics are suppressed');
  }
}

export function requirePageOrigin(page: Page, origin: string) {
  if (new URL(page.url()).origin !== origin) {
    throw new Error('Hosted sign-in reached an unapproved origin; no credentials may be entered');
  }
}

export async function closeCredentialContext(context: BrowserContext) {
  // Playwright can collect an ARIA error-context snapshot even with screenshots
  // and tracing off. Close the pages before its context-close artifact hook.
  await Promise.all(context.pages().map(page => page.close()));
  await context.close();
}

async function submitVisibleForm(page: Page, origin: string) {
  const submit = page.getByRole('button', { name: /continue|sign in|log in|submit/i })
    .filter({ visible: true }).first();
  await expect(submit).toBeVisible({ timeout: 20_000 });
  requirePageOrigin(page, origin);
  const action = await submit.evaluate(element => {
    const button = element as HTMLButtonElement;
    return button.hasAttribute('formaction') ? button.formAction : button.form?.action || window.location.href;
  });
  if (new URL(action).origin !== origin) {
    throw new Error('Hosted sign-in form targets an unapproved origin');
  }
  await submit.click();
}

export async function completeWorkosLogin(page: Page, config: {
  frontendOrigin: string; authOrigin: string; email: string; password: string;
}, audience: 'customer' | 'staff' = 'customer') {
  const staff = audience === 'staff';
  const frontendOrigin = requireHttpsOrigin(config.frontendOrigin, staff ? 'STAFF_FRONTEND_URL' : 'PLAYWRIGHT_BASE_URL');
  const authOrigin = requireHttpsOrigin(config.authOrigin, staff ? 'STAFF_WORKOS_TEST_AUTH_ORIGIN' : 'WORKOS_TEST_AUTH_ORIGIN');
  if (frontendOrigin === authOrigin) throw new Error('WorkOS test origin must be distinct from the app origin');
  try {
    await page.goto(`${frontendOrigin}/login`);
    requirePageOrigin(page, frontendOrigin);
    const button = page.getByRole('button', { name: staff ? /^sign in with workos$/i : /continue with workos/i });
    await expect(button).toBeVisible({ timeout: 20_000 });
    await button.click();
    await page.waitForURL(url => url.origin !== frontendOrigin, { timeout: 30_000 });
    requirePageOrigin(page, authOrigin);

    const emailInput = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]')
      .filter({ visible: true }).first();
    await expect(emailInput).toBeVisible({ timeout: 30_000 });
    requirePageOrigin(page, authOrigin);
    await emailInput.fill(config.email);
    const passwordInput = page.locator('input[type="password"], input[name="password"], input[autocomplete="current-password"]')
      .filter({ visible: true }).first();
    if (!(await passwordInput.isVisible().catch(() => false))) {
      await submitVisibleForm(page, authOrigin);
      await expect(passwordInput).toBeVisible({ timeout: 30_000 });
    }
    requirePageOrigin(page, authOrigin);
    await passwordInput.fill(config.password);
    await submitVisibleForm(page, authOrigin);
    await page.waitForURL(url => staff ? url.pathname === '/' : /^\/(dashboard|driver)(?:\/|$)/.test(url.pathname), { timeout: 60_000 });
    requirePageOrigin(page, frontendOrigin);
    if (staff) {
      await expect(page.getByRole('navigation', { name: 'Company operations', exact: true })).toBeVisible({ timeout: 20_000 });
    }
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('authToken'))), { timeout: 20_000 }).toBe(true);
    requirePageOrigin(page, frontendOrigin);
    const token = await page.evaluate(() => localStorage.getItem('authToken'));
    if (!token) throw new Error('Hosted sign-in returned without an app token');
    return token;
  } catch (error) {
    // Playwright fill/navigation errors can include credentials or callback URLs.
    const message = error instanceof Error ? error.message : '';
    if (message === 'Hosted sign-in reached an unapproved origin; no credentials may be entered' ||
        message === 'Hosted sign-in form targets an unapproved origin' ||
        message === 'Hosted sign-in returned without an app token') throw error;
    throw new Error('Hosted WorkOS sign-in failed; credential-bearing diagnostics are suppressed');
  }
}

export function pinnedStagingRequest(request: APIRequestContext, configuredOrigin: string) {
  const origin = requireHttpsOrigin(configuredOrigin, 'STAGING_BACKEND_URL');
  const send = (method: 'GET' | 'POST' | 'DELETE', target: string, options?: Parameters<APIRequestContext['fetch']>[1]) => {
    const url = new URL(target);
    if (url.origin !== origin || url.username || url.password) throw new Error('Staging API request target is not the approved backend');
    return request.fetch(url.href, { ...options, method, maxRedirects: 0, timeout: 15_000 }).catch(() => {
      throw new Error('Pinned staging API request failed; credential-bearing diagnostics are suppressed');
    });
  };
  return {
    get: (url: string, options?: Parameters<APIRequestContext['fetch']>[1]) => send('GET', url, options),
    post: (url: string, options?: Parameters<APIRequestContext['fetch']>[1]) => send('POST', url, options),
    delete: (url: string, options?: Parameters<APIRequestContext['fetch']>[1]) => send('DELETE', url, options),
  };
}

export async function confirmDisposableLogout(request: ReturnType<typeof pinnedStagingRequest>, origin: string, issuedToken: string) {
  const auth = { headers: { Authorization: 'Bearer ' + issuedToken } };
  const me = origin + '/api/auth/me';
  try {
    const before = await request.get(me, auth);
    if (before.status() === 401) await requireApplicationDenial(before, 401);
    else {
      if (before.status() !== 200 || !(await before.json())?.data?.user?.sessionId) return false;
      const logout = await request.post(origin + '/api/auth/logout', auth);
      if (![200, 201].includes(logout.status())) return false;
      await requireApplicationDenial(await request.get(me, auth), 401);
    }
    return true;
  } catch { return false; }
}

export async function cleanupPersistenceKey(
  request: ReturnType<typeof pinnedStagingRequest>, backendOrigin: string, keyId: string, tokens: string[],
) {
  if (!keyId) return false;
  for (const token of [...new Set(tokens.filter(Boolean))].reverse()) {
    try {
      const result = await request.delete(`${backendOrigin}/api/platform/api-keys/${encodeURIComponent(keyId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (result.status() === 200) {
        const payload = await result.json();
        const key = payload?.data?.apiKey || payload?.apiKey;
        if (key?.id === keyId && typeof key.revokedAt === 'string' && Number.isFinite(Date.parse(key.revokedAt))) return true;
      }
    } catch { /* Try another already-issued test session; never initiate a new login. */ }
  }
  return false;
}
