import { expect, test, type BrowserContext } from '@playwright/test';
import { readHostedWorkosConfig } from '../scripts/hosted-workos-config.mjs';
import { requireApiList } from '../scripts/staging-smoke-contracts.mjs';
import { cleanupPersistenceKey, closeCredentialContext, completeWorkosLogin, newHostedWorkosContext, pinnedStagingRequest, requirePageOrigin } from './helpers/hosted-workos';

// Provider credentials, tokens and one-time API secrets must not enter traces.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const config = readHostedWorkosConfig(process.env, 'customer');

function decodeExpiry(token: string) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
    return typeof parsed.exp === 'number' ? parsed.exp : null;
  } catch {
    return null;
  }
}

test.describe('hosted WorkOS session lifecycle', () => {
  test.setTimeout(300_000);
  test.describe.configure({ retries: 0 });
  test.skip(
    !config,
    'Requires explicit frontend/backend staging targets, WorkOS test credentials, and an expired staging JWT.',
  );

  test('real login, provider logout, revocation, and expiry all work', async ({ browser }) => {
    if (!config?.expiredToken) throw new Error('Hosted customer WorkOS inputs are required');
    const { backendOrigin: backendUrl, frontendOrigin, expiredToken } = config;
    const login = (page: Parameters<typeof completeWorkosLogin>[0]) => completeWorkosLogin(page, config);
    const contexts: BrowserContext[] = [];
    const tokens: string[] = [];
    let persistenceKeyId = '';
    let keyCleanedUp = false;
    const newContext = async () => {
      const context = await newHostedWorkosContext(browser, config.accessCookies);
      contexts.push(context);
      return context;
    };
    const apiContext = await newContext();
    // APIRequestContext shares the host-only Access cookie jar; the explicit
    // Trovan bearer still proves application expiry/revocation underneath it.
    const request = pinnedStagingRequest(apiContext.request, backendUrl);
    try {
    const expiredAt = decodeExpiry(expiredToken);
    expect(expiredAt, 'STAGING_EXPIRED_AUTH_TOKEN must contain an exp claim').not.toBeNull();
    expect(expiredAt!, 'STAGING_EXPIRED_AUTH_TOKEN must already be expired').toBeLessThan(
      Math.floor(Date.now() / 1000),
    );
    const expiredResponse = await request.get(`${backendUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    expect(expiredResponse.status()).toBe(401);

    const logoutContext = await newContext();
    const logoutPage = await logoutContext.newPage();
    const logoutToken = await login(logoutPage);
    tokens.push(logoutToken);
    const me = await request.get(`${backendUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${logoutToken}` },
    });
    expect(me.status()).toBe(200);
    const firstIdentityPayload = await me.json();
    const firstIdentity = firstIdentityPayload.data?.user || firstIdentityPayload.user;
    expect(Boolean(firstIdentity?.sessionId)).toBe(true);
    const persistenceKeyResponse = await request.post(
      `${backendUrl}/api/platform/api-keys`,
      {
        headers: { Authorization: `Bearer ${logoutToken}` },
        data: {
          name: `WorkOS fresh-session proof ${Date.now()}`,
          scopes: ['jobs:read'],
        },
      },
    );
    expect(persistenceKeyResponse.status()).toBe(201);
    const persistenceKeyPayload = await persistenceKeyResponse.json();
    persistenceKeyId =
      persistenceKeyPayload?.data?.apiKey?.id ||
      persistenceKeyPayload?.apiKey?.id;
    expect(persistenceKeyId).toBeTruthy();
    const logoutResponsePromise = logoutPage.waitForResponse(response =>
      response.url() === `${backendUrl}/api/auth/logout` && response.request().method() === 'POST');
    await logoutPage.getByRole('button', { name: /^Open account menu for/ }).click();
    await logoutPage.getByRole('menuitem', { name: 'Sign out' }).click();
    const logoutUrlResponse = await logoutResponsePromise;
    expect([200, 201]).toContain(logoutUrlResponse.status());
    const logoutPayload = await logoutUrlResponse.json();
    const logoutUrl = logoutPayload?.data?.url || logoutPayload?.url;
    expect(typeof logoutUrl === 'string' && logoutUrl.startsWith('https://')).toBe(true);
    await logoutPage.waitForURL(/\/login(?:[/?#]|$)/, { timeout: 45_000 });
    requirePageOrigin(logoutPage, frontendOrigin);
    expect(await logoutPage.evaluate(() => Boolean(localStorage.getItem('authToken')))).toBe(false);
    const loggedOutMe = await request.get(`${backendUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${logoutToken}` },
    });
    expect(loggedOutMe.status()).toBe(401);
    await closeCredentialContext(logoutContext);

    const freshContext = await newContext();
    const freshPage = await freshContext.newPage();
    let freshToken = '';
    try {
      freshToken = await login(freshPage);
      tokens.push(freshToken);
      const freshMe = await request.get(`${backendUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${freshToken}` },
      });
      expect(freshMe.status()).toBe(200);
      const freshIdentityPayload = await freshMe.json();
      const freshIdentity = freshIdentityPayload.data?.user || freshIdentityPayload.user;
      expect(freshIdentity.id).toBe(firstIdentity.id);
      expect(freshIdentity.organizationId).toBe(firstIdentity.organizationId);
      expect(Boolean(freshIdentity.sessionId && freshIdentity.sessionId !== firstIdentity.sessionId)).toBe(true);
      const persistedKeysResponse = await request.get(
        `${backendUrl}/api/platform/api-keys`,
        { headers: { Authorization: `Bearer ${freshToken}` } },
      );
      expect(persistedKeysResponse.status()).toBe(200);
      const persistedKeysPayload = await persistedKeysResponse.json();
      const persistedKeys = requireApiList(persistedKeysPayload, 'apiKeys');
      expect(
        persistedKeys.some(
          (item: { id?: string }) => item.id === persistenceKeyId,
        ),
      ).toBe(true);
      keyCleanedUp = await cleanupPersistenceKey(request, backendUrl, persistenceKeyId, [freshToken]);
      expect(keyCleanedUp, 'Synthetic key revocation must return the same ID and a valid revokedAt').toBe(true);
    } finally {
      await closeCredentialContext(freshContext);
    }

    const revocationContext = await newContext();
    const revocationPage = await revocationContext.newPage();
    try {
    const revocationToken = await login(revocationPage);
    tokens.push(revocationToken);
    const sessionsResponse = await request.get(`${backendUrl}/api/auth/sessions`, {
      headers: { Authorization: `Bearer ${revocationToken}` },
    });
    expect(sessionsResponse.status()).toBe(200);
    const sessionsPayload = await sessionsResponse.json();
    const sessions = requireApiList(sessionsPayload, 'sessions');
    const currentSession = sessions.find(
      (session: { current?: boolean }) => session.current,
    );
    expect(currentSession?.id).toBeTruthy();

    const revokeResponse = await request.delete(
      `${backendUrl}/api/auth/sessions/${currentSession.id}`,
      { headers: { Authorization: `Bearer ${revocationToken}` } },
    );
    expect(revokeResponse.status()).toBe(200);
    const revokedMe = await request.get(`${backendUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${revocationToken}` },
    });
    expect(revokedMe.status()).toBe(401);
    } finally {
    await closeCredentialContext(revocationContext);
    }
    } finally {
      // Covers failures during the first login, key creation and logout too.
      if (persistenceKeyId && !keyCleanedUp) {
        keyCleanedUp = await cleanupPersistenceKey(request, backendUrl, persistenceKeyId, tokens);
        if (!keyCleanedUp) test.info().annotations.push({
          type: 'cleanup-required',
          description: `Revoke synthetic WorkOS persistence key ${persistenceKeyId}; cleanup not confirmed.`,
        });
      }
      const closed = await Promise.allSettled(contexts.map(closeCredentialContext));
      if (closed.some(result => result.status === 'rejected')) {
        test.info().annotations.push({ type: 'cleanup-required', description: 'A credential-bearing browser context did not close successfully.' });
      }
    }
  });

  test('dispatcher and driver workspaces load persisted API data without preview', async ({ browser }) => {
    // A manual customer-login-only run may omit these fixtures; the protected
    // release preflight and required mode both reject that omission.
    if (!config?.customerToken || !config.driverToken) {
      test.skip(true, 'Requires staging dispatcher and driver sessions.');
      return;
    }
    const { frontendOrigin, backendOrigin } = config;
    const contexts: BrowserContext[] = [];
    let stage = 'dispatcher readback';
    try {
      for (const surface of [
        { role: 'dispatcher', token: config.customerToken, path: '/dispatch', dataPath: '/api/dispatch/board' },
        { role: 'driver', token: config.driverToken, path: '/driver', dataPath: '/api/driver/manifest' },
      ] as const) {
        stage = `${surface.role} readback`;
        const context = await newHostedWorkosContext(browser, config.accessCookies);
        contexts.push(context);
        const page = await context.newPage();
        // Use only a real disposable staging session, scoped to this origin.
        // Do not seed preview users, routes, or other local fixture data.
        await page.addInitScript(({ origin, token }) => {
          if (window.location.origin === origin) window.localStorage.setItem('authToken', token);
        }, { origin: frontendOrigin, token: surface.token });
        const [data] = await Promise.all([
          page.waitForResponse(response => response.url() === backendOrigin + surface.dataPath &&
            response.request().method() === 'GET', { timeout: 45_000 }),
          page.goto(frontendOrigin + '/dispatch', { waitUntil: 'domcontentloaded', timeout: 30_000 }),
        ]);
        expect(data.status()).toBe(200);
        await page.waitForURL(url => url.origin === frontendOrigin && url.pathname === surface.path);
        if (surface.role === 'dispatcher') {
          await expect(page.getByTestId('dispatch-board-page')).toBeVisible();
        } else {
          // Direct navigation to /dispatch must route the real driver to
          // their driver workspace, not expose the dispatcher board.
          await expect(page.getByText('TROVAN DRIVER', { exact: true })).toBeVisible();
          await expect(page.getByTestId('dispatch-board-page')).toHaveCount(0);
        }
        await expect(page.getByText(/^(Preview|Simulated|Degraded) data mode$/i)).toHaveCount(0);
        requirePageOrigin(page, frontendOrigin);
      }
    } catch {
      throw new Error(`Hosted workspace failed at ${stage}; credential-bearing diagnostics are suppressed`);
    } finally {
      const closed = await Promise.allSettled(contexts.map(closeCredentialContext));
      if (closed.some(result => result.status === 'rejected')) {
        throw new Error('A credential-bearing staging workspace context failed to close');
      }
    }
  });
});
