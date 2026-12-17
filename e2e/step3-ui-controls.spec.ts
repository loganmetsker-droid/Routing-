import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

function readLocalEnv() {
  const envPath = path.join(process.cwd(), 'backend', '.env.local');
  if (!existsSync(envPath)) return {};
  return Object.fromEntries(
    readFileSync(envPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => {
        const [key, ...rest] = line.split('=');
        return [key, rest.join('=').replace(/^['"]|['"]$/g, '')];
      }),
  ) as Record<string, string>;
}

async function useAuthenticatedSession(page: Page, baseURL?: string) {
  const env = readLocalEnv();
  const email = process.env.PLAYWRIGHT_AUTH_EMAIL || env.AUTH_ADMIN_EMAIL;
  const password = process.env.PLAYWRIGHT_AUTH_PASSWORD || env.AUTH_ADMIN_PASSWORD;

  if (baseURL && email && password) {
    const response = await page.request.post(new URL('/api/auth/login', baseURL).toString(), {
      data: { email, password },
    }).catch(() => null);
    if (response?.ok()) {
      const payload = await response.json();
      const token =
        payload?.data?.accessToken ||
        payload?.accessToken ||
        payload?.token;
      if (token) {
        await page.addInitScript((authToken) => {
          window.localStorage.setItem('authToken', authToken);
        }, token);
        return;
      }
    }
  }

  await page.addInitScript(() => {
    window.localStorage.setItem('authToken', 'preview-auth-bypass');
    window.localStorage.setItem('trovan-preview-auth-user', JSON.stringify({
      id: 'step3-ui-controls-user',
      email: 'dispatcher@trovan.local',
      role: 'dispatcher',
      roles: ['DISPATCHER'],
      organizationId: 'step3-ui-controls-org',
      sessionId: 'step3-ui-controls-session',
    }));
  });
}

async function gotoProtected(page: Page, targetPath: string, baseURL?: string) {
  await useAuthenticatedSession(page, baseURL);
  await page.goto(targetPath, { waitUntil: 'domcontentloaded' });
  await page.locator('#root').waitFor({ state: 'visible' });
  await expect(page.getByText(/Workspace Failed To Render/i)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Welcome back$/ })).toHaveCount(0);
}

test.describe('Step 3 migrated UI controls', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('tracking exposes map style and route scope controls', async ({ page }, testInfo) => {
    await gotoProtected(page, '/tracking', testInfo.project.use.baseURL);

    const appearance = page.getByRole('group', { name: 'Map appearance' });
    const daylight = appearance.getByRole('button', { name: 'Daylight', exact: true });
    const dusk = appearance.getByRole('button', { name: 'Dusk', exact: true });
    const aerial = appearance.getByRole('button', { name: 'Aerial', exact: true });
    await expect(daylight).toHaveAttribute('aria-pressed', 'true');
    await dusk.press('Enter');
    await expect(dusk).toHaveAttribute('aria-pressed', 'true');
    await expect(daylight).toHaveAttribute('aria-pressed', 'false');
    await aerial.click();
    await expect(aerial).toHaveAttribute('aria-pressed', 'true');
    await expect(dusk).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('button', { name: /^Planned$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Actual$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Both$/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('POD exposes working labelled filters and a keyboard-operable refresh switch', async ({ page }, testInfo) => {
    await gotoProtected(page, '/pod', testInfo.project.use.baseURL);
    await expect(page.getByRole('button', { name: /^Export$/ })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Status' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Driver' })).toBeVisible();
    const autoRefresh = page.getByRole('checkbox', { name: 'Auto refresh proof records' });
    await expect(autoRefresh).toBeChecked();
    await autoRefresh.focus();
    await page.keyboard.press('Space');
    await expect(autoRefresh).not.toBeChecked();
    await expect(page.getByText('POD auto refresh paused.')).toBeVisible();

    await page.getByRole('combobox', { name: 'Status' }).click();
    await page.getByRole('option', { name: 'Evidence pending' }).click();
    await expect(page.getByRole('table', { name: 'Proof of delivery queue' }).locator('tbody')).toContainText('Evidence pending');
    await expect(page.getByRole('columnheader', { name: 'Stop time' })).toBeVisible();
    await expect(page.getByText('All matching proof records are shown.')).toBeVisible();
  });

  test('exceptions, reports, and vehicles expose expected utility controls', async ({ page }, testInfo) => {

    await gotoProtected(page, '/exceptions', testInfo.project.use.baseURL);
    await expect(page.getByRole('button', { name: /^New exception$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^All \d+$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Open \d+$/ })).toBeVisible();

    await gotoProtected(page, '/analytics', testInfo.project.use.baseURL);
    await expect(page.getByRole('button', { name: /^View$/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Reports', level: 1, exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: /^Export$/ })).toBeVisible();

    await gotoProtected(page, '/vehicles', testInfo.project.use.baseURL);
    await expect(page.getByRole('textbox', { name: 'Search fleet' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Operating state' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Sort' })).toBeVisible();
    await expect(page.getByText(/^All \d+$/, { exact: true })).toBeVisible();
  });

  test('customer detail tabs switch the selected record content and remove fake paging', async ({ page }, testInfo) => {
    await gotoProtected(page, '/customers', testInfo.project.use.baseURL);
    await expect(page.getByText('All matching customers are shown.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save View' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '+ Add Segment' })).toHaveCount(0);

    await page.getByRole('tab', { name: /^Contacts/ }).click();
    await expect(page.getByText('Contact methods', { exact: true })).toBeVisible();
    await expect(page.getByText('Company Summary', { exact: true })).toHaveCount(0);

    await page.getByRole('tab', { name: 'Jobs', exact: true }).click();
    await expect(page.getByText('Related jobs', { exact: true })).toBeVisible();
  });

  test('driver roster does not present profile fields as live operational performance', async ({ page }, testInfo) => {
    await gotoProtected(page, '/drivers', testInfo.project.use.baseURL);
    await expect(page.getByRole('columnheader', { name: 'Profile completeness' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Safety Score' })).toHaveCount(0);
    await expect(page.getByText('Hours Of Service (Today)', { exact: true })).toHaveCount(0);
    await expect(page.getByText('All matching drivers are shown.')).toBeVisible();
  });

  test('routing map modes expose an observable selected state', async ({ page }, testInfo) => {
    await gotoProtected(page, '/routing?scenario=dense-route-day', testInfo.project.use.baseURL);
    await expect(page.getByTestId('routing-workspace-page')).toBeVisible({ timeout: 20_000 });

    const expectedLabels = ['Selected route', 'All routes', 'Route density', 'Exceptions only'];
    for (const label of expectedLabels) {
      await page.getByRole('combobox', { name: 'Map display mode' }).selectOption({ label });
      await expect(page.getByTestId('routing-map-mode-state').locator('option:checked')).toHaveText(label);
    }
  });
});
