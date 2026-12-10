import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { readHostedWorkosConfig } from '../scripts/hosted-workos-config.mjs';
import { cleanupPersistenceKey, closeCredentialContext, completeWorkosLogin, confirmDisposableLogout, newHostedWorkosContext, pinnedStagingRequest, requireHttpsOrigin } from './helpers/hosted-workos';

// All browser requests are fulfilled in-memory. No WorkOS or staging host is used.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const config = {
  frontendOrigin: 'https://app.staging.test', authOrigin: 'https://auth.staging.test',
  email: 'synthetic@example.test', password: 'synthetic-password-not-a-credential',
};
const foreign = 'https://unapproved.test';
type Mode = 'single' | 'split' | 'driver' | 'foreign-provider' | 'foreign-password' | 'foreign-callback' | 'foreign-form';

async function fixture(page: Page, mode: Mode, inspect?: (origin: string, cookie: string) => void) {
  const requests: string[] = [];
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    requests.push(url.origin + url.pathname);
    if (inspect) inspect(url.origin, (await route.request().allHeaders()).cookie ?? '');
    let html = '';
    if (url.origin === config.frontendOrigin && url.pathname === '/login') {
      html = `<button onclick="location.href='${mode === 'foreign-provider' ? foreign : config.authOrigin}/signin'">Continue with WorkOS</button>`;
    } else if (url.pathname === '/dashboard' || url.pathname === '/driver') {
      html = '<script>localStorage.setItem("authToken", "synthetic-session-token")</script><h1>Workspace</h1>';
    } else {
      const splitFirst = ['split', 'foreign-password'].includes(mode) && url.pathname === '/signin';
      const destination = splitFirst
        ? `${mode === 'foreign-password' ? foreign : config.authOrigin}/password`
        : `${mode === 'foreign-callback' ? foreign : config.frontendOrigin}/${mode === 'driver' ? 'driver' : 'dashboard'}`;
      html = `<form ${mode === 'foreign-form' ? `action="${foreign}/capture"` : `onsubmit="event.preventDefault();location.href='${destination}'"`}>
        <label>Email <input type="email"></label>
        ${splitFirst ? '' : '<label>Password <input type="password"></label>'}
        <button type="submit">Continue</button></form>`;
    }
    await route.fulfill({ contentType: 'text/html', body: html });
  });
  return requests;
}

test('Access cookies follow only their exact staging hosts and never create a WorkOS session', async ({ browser }) => {
  const backend = 'https://api.staging.test';
  const staff = 'https://staff.staging.test';
  const sibling = 'https://sub.app.staging.test';
  const now = Math.floor(Date.now() / 1_000);
  const authorization = 'eyJhbGciOiJSUzI1NiJ9.' +
    Buffer.from(JSON.stringify({ iat: now - 1, exp: now + 3_600 })).toString('base64url') + '.fake';
  const pair = (origin: string, binding: string) => JSON.stringify({ origin, authorization, binding });
  const stagedConfig = readHostedWorkosConfig({
    PLAYWRIGHT_BASE_URL: config.frontendOrigin,
    LAUNCH_AUDIT_API_URL: backend,
    WORKOS_TEST_AUTH_ORIGIN: config.authOrigin,
    WORKOS_TEST_EMAIL: config.email,
    WORKOS_TEST_PASSWORD: config.password,
    STAGING_EXPIRED_AUTH_TOKEN: 'synthetic',
    TROVAN_STAGING_CUSTOMER_ACCESS_SESSION: pair(config.frontendOrigin, 'customer-bound'),
    TROVAN_STAGING_API_ACCESS_SESSION: pair(backend, 'api-bound'),
    TROVAN_STAGING_STAFF_ACCESS_SESSION: pair(staff, 'staff-bound'),
  }, 'customer');
  expect(stagedConfig?.accessCookies).toHaveLength(4);
  const seen = new Map<string, string>();
  const context = await newHostedWorkosContext(browser, stagedConfig?.accessCookies);
  try {
    const page = await context.newPage();
    await fixture(page, 'single', (origin, cookie) => { seen.set(origin, cookie); });
    await page.goto(config.frontendOrigin + '/login');
    expect(await page.evaluate(() => ({ cookies: document.cookie, auth: localStorage.getItem('authToken') })))
      .toEqual({ cookies: '', auth: null });
    // The API is a sibling origin, like the protected staging deployment.
    await page.route(backend + '/api/ping', async route => {
      seen.set(backend, (await route.request().allHeaders()).cookie ?? '');
      await route.fulfill({
        body: 'ok',
        headers: { 'access-control-allow-origin': config.frontendOrigin, 'access-control-allow-credentials': 'true' },
      });
    });
    expect(await page.evaluate(async api => (await fetch(api, { credentials: 'include' })).text(), backend + '/api/ping'))
      .toBe('ok');
    await page.goto(sibling + '/ping');
    await page.goto(staff + '/ping');
    expect(await completeWorkosLogin(page, config)).toBe('synthetic-session-token');
    expect(seen.get(config.frontendOrigin)).toContain('CF_Binding=customer-bound');
    expect(seen.get(backend)).toContain('CF_Binding=api-bound');
    for (const origin of [config.authOrigin, staff, sibling]) expect(seen.get(origin)).toBe('');
  } finally {
    await closeCredentialContext(context);
  }
  const fresh = await newHostedWorkosContext(browser, stagedConfig?.accessCookies);
  try {
    const page = await fresh.newPage();
    await fixture(page, 'single');
    await page.goto(config.frontendOrigin + '/login');
    expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeNull();
  } finally {
    await closeCredentialContext(fresh);
  }
});

for (const mode of ['single', 'split', 'driver'] as const) {
  test(`accepts configured provider and exact app return: ${mode}`, async ({ page }) => {
    await fixture(page, mode);
    expect(await completeWorkosLogin(page, config)).toBe('synthetic-session-token');
    expect(new URL(page.url()).origin).toBe(config.frontendOrigin);
  });
}

for (const mode of ['foreign-provider', 'foreign-password'] as const) {
  test(`does not enter credentials on an unapproved page: ${mode}`, async ({ page }) => {
    await fixture(page, mode);
    await expect(completeWorkosLogin(page, config)).rejects.toThrow('unapproved origin');
    expect(new URL(page.url()).origin).toBe(foreign);
    await expect(page.locator('input[type="password"]')).toHaveValue('');
    await expect(page.locator('input[type="email"]')).toHaveValue('');
  });
}

test('rejects a spoofed dashboard callback even if it supplies an app token', async ({ page }) => {
  await fixture(page, 'foreign-callback');
  await expect(completeWorkosLogin(page, config)).rejects.toThrow('unapproved origin');
});

test('does not submit a native form to another origin', async ({ page }) => {
  const requests = await fixture(page, 'foreign-form');
  await expect(completeWorkosLogin(page, config)).rejects.toThrow('form targets an unapproved origin');
  expect(requests.some(url => url.startsWith(foreign))).toBe(false);
});

test('rejects unsafe configuration without echoing supplied credentials', () => {
  for (const value of ['', 'http://app.test', 'https://app.test/path', 'https://app.test?secret=hidden', 'https://user:hidden@app.test', 'https://app.test#hidden']) {
    expect(() => requireHttpsOrigin(value, 'TEST_ORIGIN')).toThrow(/^TEST_ORIGIN must be an explicit HTTPS origin/);
  }
  expect(requireHttpsOrigin('https://app.test/', 'TEST_ORIGIN')).toBe('https://app.test');
});

test('pins authenticated API calls, disables redirects and bounds request time', async () => {
  const calls: unknown[][] = [];
  const raw = { fetch: async (...args: unknown[]) => { calls.push(args); return { status: () => 307 }; } } as unknown as APIRequestContext;
  const api = pinnedStagingRequest(raw, 'https://api.staging.test');
  const response = await api.get('https://api.staging.test/api/auth/me', { maxRedirects: 10, timeout: 0, headers: { Authorization: 'Bearer synthetic' } });
  expect(response.status()).toBe(307);
  expect(calls[0][1]).toMatchObject({ method: 'GET', maxRedirects: 0, timeout: 15_000 });
  expect(() => api.post('https://unapproved.test/api/auth/me')).toThrow('approved backend');
  expect(calls).toHaveLength(1);
});

test('only real application revocation confirms cleanup of the one synthetic login', async () => {
  const origin = 'https://api.staging.test';
  const active = { data: { user: { sessionId: 'test-session' } } };
  const denied = { data: null, error: { code: 'Unauthorized' }, meta: { request_id: 'test' } };
  for (const [finalStatus, type, body, success] of [
    [401, 'application/json', denied, true], [401, 'text/html', '<form>Sign in</form>', false],
    [200, 'application/json', active, false], [302, 'text/html', '', false],
  ] as const) {
    let loggedOut = false;
    const paths: string[] = [];
    const request = {
      get: async (target: string) => { paths.push(target); return {
        status: () => loggedOut ? finalStatus : 200, json: async () => loggedOut ? body : active,
        headers: () => ({ 'content-type': loggedOut ? type : 'application/json' }),
      }; },
      post: async (target: string) => { paths.push(target); loggedOut = true; return { status: () => 201 }; },
    } as unknown as ReturnType<typeof pinnedStagingRequest>;
    expect(await confirmDisposableLogout(request, origin, 'generated-by-this-case-only')).toBe(success);
    expect(paths).toEqual([origin + '/api/auth/me', origin + '/api/auth/logout', origin + '/api/auth/me']);
  }
});

test('cleanup retries only known sessions and reports unconfirmed cleanup', async () => {
  const calls: { target: string; authorization: string }[] = [];
  const api = { delete: async (target: string, options: { headers: { Authorization: string } }) => {
    calls.push({ target, authorization: options.headers.Authorization });
    return { status: () => options.headers.Authorization === 'Bearer first' ? 200 : 401,
      json: async () => ({ data: { apiKey: { id: 'synthetic-key', revokedAt: '2026-09-21T20:00:00Z' } } }),
    };
  } } as unknown as ReturnType<typeof pinnedStagingRequest>;
  expect(await cleanupPersistenceKey(api, 'https://api.staging.test', 'synthetic-key', ['first', 'revoked', 'revoked'])).toBe(true);
  expect(calls.map(call => call.authorization)).toEqual(['Bearer revoked', 'Bearer first']);
  expect(calls.every(call => call.target === 'https://api.staging.test/api/platform/api-keys/synthetic-key')).toBe(true);
  expect(await cleanupPersistenceKey(api, 'https://api.staging.test', 'synthetic-key', ['revoked'])).toBe(false);
  const before = calls.length;
  expect(await cleanupPersistenceKey(api, 'https://api.staging.test', '', ['first'])).toBe(false);
  expect(calls).toHaveLength(before);
});

test('transport errors cannot print bearer headers in test diagnostics', async () => {
  const raw = { fetch: async () => { throw new Error('request failed Authorization: Bearer synthetic-sensitive-value'); } } as unknown as APIRequestContext;
  await expect(pinnedStagingRequest(raw, 'https://api.staging.test').get('https://api.staging.test/api/auth/me'))
    .rejects.toThrow(/^Pinned staging API request failed; credential-bearing diagnostics are suppressed$/);
});

test('a 200 without matching revocation evidence is not successful cleanup', async () => {
  for (const apiKey of [{ id: 'synthetic-key' }, { id: 'synthetic-key', revokedAt: 'invalid' }, { id: 'different-key', revokedAt: '2026-09-21T20:00:00Z' }]) {
    const api = { delete: async () => ({ status: () => 200, json: async () => ({ data: { apiKey } }) }) } as unknown as ReturnType<typeof pinnedStagingRequest>;
    expect(await cleanupPersistenceKey(api, 'https://api.staging.test', 'synthetic-key', ['known-session'])).toBe(false);
  }
});

test('credential pages are gone before the context-close artifact hook', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<label>Email <input value="synthetic@example.test"></label>');
  const realClose = context.close.bind(context);
  let pagesAtClose = -1;
  context.close = async options => {
    pagesAtClose = context.pages().length;
    await realClose(options);
  };
  await closeCredentialContext(context);
  expect(page.isClosed()).toBe(true);
  expect(pagesAtClose).toBe(0);
});
