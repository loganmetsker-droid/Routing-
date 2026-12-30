import { expect, test, type Page } from '@playwright/test';

const authConfig = (options: { workos?: boolean; local?: boolean; incomplete?: boolean } = {}) => ({
  auth: {
    preferredProvider: 'workos',
    enabled: options.workos ?? false,
    configured: options.workos ?? false,
    localLoginAllowed: options.local ?? false,
    workos: {
      clientIdConfigured: options.workos ?? false,
      apiKeyConfigured: options.workos && !options.incomplete,
      mfaManagedByProvider: options.workos ?? false,
    },
  },
});

async function mockLogin(page: Page, baseURL: string | undefined, reply: () => Promise<unknown> | unknown) {
  const origin = new URL(baseURL ?? 'https://invalid.example.test');
  test.skip(!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Synthetic login cases require a loopback frontend.');
  const calls: string[] = [];
  await page.context().route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/config' && request.method() === 'GET') {
      calls.push(url.pathname);
      const response = await reply();
      return response === null ? route.abort() : route.fulfill({ json: response });
    }
    if (request.method() === 'GET' && url.origin === origin.origin && !url.pathname.startsWith('/api/')) {
      return route.continue();
    }
    calls.push(request.method() + ' ' + url.pathname);
    return route.abort();
  });
  return calls;
}

test.use({ serviceWorkers: 'block' });

test('sign-in capabilities are hidden while loading, and a closed config offers recovery', async ({ page, baseURL }, testInfo) => {
  let finish: (result: unknown) => void = () => {};
  const pending = new Promise<unknown>((resolve) => { finish = resolve; });
  const calls = await mockLogin(page, baseURL, () => pending);
  await page.goto('/login?auth=live', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Checking sign-in availability...')).toBeVisible();
  await expect(page.getByTestId('login-form')).toHaveCount(0);
  finish(authConfig());
  const notice = page.getByRole('alert').filter({ hasText: 'Sign-in is temporarily unavailable.' });
  await expect(notice).toBeVisible();
  const contrast = await notice.getByRole('button', { name: 'Retry', exact: true }).evaluate((button) => {
    const style = getComputedStyle(button);
    const luminance = (rgb: string) => (rgb.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 3)
      .map(Number).map(x => x / 255).map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    if (style.backgroundImage !== 'none' || !style.backgroundColor.startsWith('rgb(')) return 0;
    const shades = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a);
    return (shades[0] + 0.05) / (shades[1] + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  await expect(notice.getByRole('link', { name: 'Request access/support' })).toHaveAttribute('href', /^mailto:support@trytrovan\.com/);
  await expect(page.getByTestId('login-form')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Continue with WorkOS' })).toHaveCount(0);
  expect(calls).toEqual(['/api/auth/config']);
  if (process.env.TROVAN_CAPTURE_LOGIN_STATES === 'true') {
    for (const [name, width, height] of [['desktop', 1440, 900], ['tablet', 768, 900], ['mobile', 390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`login-unavailable-${name}.png`) });
    }
  }
});

test('keyboard retry recovers from a network error into WorkOS without offering passwords', async ({ page, baseURL }) => {
  let count = 0;
  const calls = await mockLogin(page, baseURL, () => ++count === 1 ? null : authConfig({ workos: true }));
  await page.goto('/login?auth=live');
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Continue with WorkOS' })).toBeVisible();
  await expect(page.getByTestId('login-form')).toHaveCount(0);
  expect(calls).toEqual(['/api/auth/config', '/api/auth/config']);
});

test('a working local password capability is shown only when explicitly allowed', async ({ page, baseURL }) => {
  await mockLogin(page, baseURL, () => authConfig({ local: true }));
  await page.goto('/login?auth=live');
  await expect(page.getByRole('textbox', { name: 'Email' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Email' })).toHaveAttribute('autocomplete', 'username');
  await expect(page.getByTestId('login-password')).toHaveAttribute('type', 'password');
  await expect(page.getByTestId('login-password')).toHaveAttribute('autocomplete', 'current-password');
  await expect(page.getByRole('button', { name: 'Continue with WorkOS' })).toHaveCount(0);
});

test('an incomplete WorkOS config does not advertise MFA or a redirect', async ({ page, baseURL }) => {
  await mockLogin(page, baseURL, () => authConfig({ workos: true, incomplete: true }));
  await page.goto('/login?auth=live');
  await expect(page.getByText('Sign-in is temporarily unavailable.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with WorkOS' })).toHaveCount(0);
  await expect(page.getByText(/sign-in policy applies in WorkOS/)).toHaveCount(0);
});

test('a returning customer can identify the sign-in page and get back to the public site by keyboard', async ({ page, baseURL }) => {
  await mockLogin(page, baseURL, () => authConfig());
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/login?auth=live');
  await expect(page.getByRole('main', { name: 'Welcome back' }).getByRole('heading', { level: 1 })).toBeVisible();
  const back = page.getByRole('link', { name: 'Back to website' });
  await page.keyboard.press('Tab');
  await expect(back).toBeFocused();
  await expect(back).toHaveCSS('outline-style', 'solid');
  await expect(back).toHaveAttribute('href', '/');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new URL('/', baseURL).href);
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toHaveCount(0);
});

test('malformed non-boolean capabilities never enable password or WorkOS sign-in', async ({ page, baseURL }) => {
  await mockLogin(page, baseURL, () => ({
    auth: { preferredProvider: 'workos', enabled: 'false', configured: 'false', localLoginAllowed: 'false',
      workos: { clientIdConfigured: 'false', apiKeyConfigured: 'false' } },
  }));
  await page.goto('/login?auth=live');
  await expect(page.getByText('Sign-in is temporarily unavailable.')).toBeVisible();
  await expect(page.getByTestId('login-form')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Continue with WorkOS' })).toHaveCount(0);
});

test('the customer login returns to the public site without forwarding private navigation context', async ({ browser, baseURL }) => {
  const local = new URL(baseURL!);
  expect(local.hostname).toBe('127.0.0.1');
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const marketingRequests: Array<{ url: string; referer?: string }> = [];
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === 'https://trytrovan.com' && request.isNavigationRequest()) {
        marketingRequests.push({ url: request.url(), referer: request.headers().referer });
        return route.fulfill({ contentType: 'text/html', body: '<h1>Public website fixture</h1>' });
      }
      if (url.origin !== 'https://app.trytrovan.com') return route.abort();
      if (url.pathname === '/api/auth/config') return route.fulfill({ json: authConfig() });
      if (url.pathname.startsWith('/api/')) return route.abort();
      const response = await route.fetch({ url: new URL(url.pathname, local).href, maxRedirects: 0 });
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    const login = 'https://app.trytrovan.com/login?auth=live&fixture=private#secret-fixture';
    await page.goto(login);
    const back = page.getByRole('link', { name: 'Back to website' });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute('href', 'https://trytrovan.com/');
    await page.keyboard.press('Tab');
    await expect(back).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('https://trytrovan.com/');
    await expect(page.getByRole('heading', { name: 'Public website fixture' })).toBeVisible();
    expect(marketingRequests).toEqual([{ url: 'https://trytrovan.com/', referer: undefined }]);
    await page.goBack();
    await expect(page).toHaveURL(login);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await back.click();
    await expect(page.getByRole('heading', { name: 'Public website fixture' })).toBeVisible();
  } finally {
    await context.close();
  }
});
