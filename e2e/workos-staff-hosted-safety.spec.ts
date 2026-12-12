import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { exerciseHostedStaffWorkos } from './helpers/hosted-staff-workos';

// Synthetic provider and backend responses; no hosted requests.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const config = {
  frontendOrigin: 'https://staff.staging.test',
  backendOrigin: 'https://backend.staging.test',
  authOrigin: 'https://staff-auth.staging.test',
  email: 'staff@example.test',
  password: 'synthetic-staff-password',
  customerToken: 'synthetic-customer',
  driverToken: 'synthetic-driver',
};
const staffToken = 'synthetic-staff-session';
const logoutApi = config.backendOrigin + '/api/auth/staff/logout';
const logoutProvider = 'https://api.workos.com/user_management/sessions/logout?' + new URLSearchParams({
  session_id: 'synthetic-workos-session', return_to: config.frontendOrigin + '/login',
});

async function fixture(page: Page, failure?: 'missing-denial' | 'no-revocation' | 'malformed-list') {
  let signedOut = false;
  const reads: Array<{ method: string; token: string; maxRedirects: number }> = [];
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.href === logoutApi) {
      const headers = {
        'access-control-allow-origin': config.frontendOrigin,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'Authorization',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      signedOut = true;
      return route.fulfill({ status: 201, json: { data: { url: logoutProvider } }, headers });
    }
    let body = '';
    if (url.origin === config.frontendOrigin && url.pathname === '/login') {
      body = `<button onclick="location.href='${config.authOrigin}/signin'">Sign in with WorkOS</button>`;
    } else if (url.origin === config.authOrigin && url.pathname === '/signin') {
      body = `<form onsubmit="event.preventDefault();location.href='${config.frontendOrigin}/'">
        <label>Email <input type="email" required></label>
        <label>Password <input type="password" required></label>
        <button>Continue</button></form>`;
    } else if (url.href === logoutProvider) {
      body = `<script>location.replace('${config.frontendOrigin}/login')</script>`;
    } else if (url.href === config.frontendOrigin + '/') {
      body = `<script>localStorage.setItem("authToken", "${staffToken}")</script>
        <nav aria-label="Company operations"><a href="/">Organizations</a></nav>
        <button onclick="fetch('${logoutApi}', {method:'POST',headers:{Authorization:'Bearer ${staffToken}'}})
          .then(r=>r.json()).then(result=>{localStorage.removeItem('authToken');location.assign(result.data.url);})">Sign out</button>`;
    }
    return route.fulfill({ contentType: 'text/html', body });
  });
  const request = { fetch: async (_url: string, options: { method: string; headers: { Authorization: string }; maxRedirects: number }) => {
    const token = options.headers.Authorization.replace(/^Bearer /, '');
    reads.push({ method: options.method, token, maxRedirects: options.maxRedirects });
    if (options.method === 'POST') signedOut = true;
    const staff = token === staffToken;
    const status = options.method === 'POST' ? 201
        : staff ? signedOut && failure !== 'no-revocation' ? 401 : 200
          : failure === 'missing-denial' && token === config.customerToken ? 200 : 403;
    return {
      status: () => status,
      json: async () => status === 401 || status === 403
        ? { data: null, error: { code: status === 401 ? 'Unauthorized' : 'Forbidden' }, meta: { request_id: 'synthetic-request' } }
        : ({ data: {
        items: failure === 'malformed-list' ? [{}] : [{ id: 'synthetic-organization' }],
        total: 1, nextCursor: null,
      } }),
      headers: () => ({ 'cache-control': 'no-store', 'content-type': 'application/json' }),
    };
  } } as unknown as APIRequestContext;
  return { request, reads };
}

test('staff gate reaches the guarded workspace, signs out and requires denial of the old session', async ({ page }) => {
  const { request, reads } = await fixture(page);
  await exerciseHostedStaffWorkos(page, request, config, () => { throw new Error('cleanup should not be needed'); });
  await expect(page.getByRole('button', { name: 'Sign in with WorkOS' })).toBeVisible();
  expect(reads).toEqual([staffToken, config.customerToken, config.driverToken, staffToken]
    .map(token => ({ method: 'GET', token, maxRedirects: 0 })));
});

test('staff gate fails on a missing customer-denial result and checks cleanup of the disposable login', async ({ page }) => {
  const { request, reads } = await fixture(page, 'missing-denial');
  let cleanupWarning = false;
  await expect(exerciseHostedStaffWorkos(page, request, config, () => { cleanupWarning = true; }))
    .rejects.toThrow('Hosted staff WorkOS failed at customer denial');
  expect(reads.slice(-2).map(({ method, token }) => ({ method, token }))).toEqual(
    [{ method: 'POST', token: staffToken }, { method: 'GET', token: staffToken }],
  );
  expect(cleanupWarning).toBe(false);
});

test('staff gate fails and reports cleanup when browser sign-out did not revoke the session', async ({ page }) => {
  const { request } = await fixture(page, 'no-revocation');
  let cleanupWarning = false;
  await expect(exerciseHostedStaffWorkos(page, request, config, () => { cleanupWarning = true; }))
    .rejects.toThrow('Hosted staff WorkOS failed at old staff session denial');
  expect(cleanupWarning).toBe(true);
});

test('staff gate rejects unverifiable organization records and revokes the disposable login', async ({ page }) => {
  const { request, reads } = await fixture(page, 'malformed-list');
  let cleanupWarning = false;
  await expect(exerciseHostedStaffWorkos(page, request, config, () => { cleanupWarning = true; }))
    .rejects.toThrow('Hosted staff WorkOS failed at staff organization readback');
  expect(reads.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET']);
  expect(cleanupWarning).toBe(false);
});
