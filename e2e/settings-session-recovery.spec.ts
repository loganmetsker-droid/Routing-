import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

for (const width of [1536, 898, 390]) {
  for (const mode of ['light', 'dark']) {
    test(`session inventory recovery and keyboard revocation ${width} ${mode}`, async ({ page, context }) => {
      test.setTimeout(35_000);
      await page.setViewportSize({ width, height: 960 });
      await preparePreviewSession(page, { role: 'owner', authToken: 'synthetic-session-ui-test' });
      await page.addInitScript(value => localStorage.setItem('trovan.theme.mode', value), mode);
      await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 'owner-test', role: 'owner', roles: ['OWNER'], organizationId: 'org-test' } } }));
      let state: 'malformed' | 'populated' | 'empty' | 'denied' = 'malformed';
      let denyRevoke = true;
      let deletes = 0;
      let reads = 0;
      let release: (() => void) | undefined;
      let hold = true;
      const rows = [
        { id: 'session-current', authProvider: 'workos', current: true, userAgent: 'Current synthetic device' },
        { id: 'session-other', authProvider: 'workos', current: false, userAgent: 'Other synthetic device', revokedAt: null as string | null },
      ];
      await page.route('**/api/auth/sessions', async route => {
        reads++;
        if (hold) await new Promise<void>(resolve => { release = resolve; });
        if (state === 'denied') return route.fulfill({ status: 403, json: { message: 'Session access denied' } });
        await route.fulfill({ json: state === 'malformed' ? { data: {} } : { data: { items: state === 'empty' ? [] : rows } } });
      });
      await page.route('**/api/auth/sessions/session-other', async route => {
        expect(route.request().method()).toBe('DELETE');
        deletes++;
        if (denyRevoke) return route.fulfill({ status: 403, json: { message: 'Synthetic revoke denied' } });
        rows[1].revokedAt = new Date().toISOString();
        return route.fulfill({ json: { data: { session: { id: 'session-other', revokedAt: new Date().toISOString() } } } });
      });
      await page.goto('/settings?dataMode=live', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /^Identity(?:\s|$)/ }).click();
      const panel = page.locator('[aria-label="Sessions and devices"]');
      await expect(panel.getByRole('status')).toHaveText('Loading sessions…');
      await expect(panel.getByText('No session records found')).toHaveCount(0);
      hold = false;
      await expect.poll(() => Boolean(release)).toBe(true);
      release!();
      await expect(panel.getByRole('alert')).toContainText('Session list unavailable');
      await expect(panel.getByText('No session records found')).toHaveCount(0);
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `.tmp/playwright/settings-sessions/sessions-error-${width}-${mode}.png`, fullPage: true });
      state = 'populated';
      await panel.getByRole('button', { name: 'Retry sessions' }).focus();
      await page.keyboard.press('Enter');
      await expect(panel).toContainText('Other synthetic device');
      await expect(panel).toContainText('2 recorded');
      const revoke = panel.getByRole('button', { name: 'Revoke', exact: true });
      state = 'denied';
      await context.setOffline(true);
      await context.setOffline(false);
      await expect(panel.getByRole('alert')).toContainText('Session list unavailable');
      await expect(panel).not.toContainText('Other synthetic device');
      await expect(revoke).toHaveCount(0);
      state = 'populated';
      await panel.getByRole('button', { name: 'Retry sessions' }).focus();
      await page.keyboard.press('Enter');
      await expect(revoke).toHaveCount(1);
      await revoke.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => deletes).toBe(1);
      await expect(page.getByRole('alert').filter({ hasText: 'Synthetic revoke denied' })).toBeVisible();
      await expect(page.getByText('Session revoked.', { exact: true })).toHaveCount(0);
      await expect(panel).toContainText('Other synthetic device');
      denyRevoke = false;
      await revoke.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => deletes).toBe(2);
      await expect(panel).toContainText('Other synthetic device');
      await expect(panel).toContainText('workos • revoked');
      await expect(revoke).toHaveCount(0);
      await expect(page.getByText('Session revoked.', { exact: true })).toBeVisible();
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `.tmp/playwright/settings-sessions/sessions-success-${width}-${mode}.png`, fullPage: true });
      state = 'empty';
      await page.reload();
      await page.getByRole('button', { name: /^Identity(?:\s|$)/ }).click();
      await expect(panel).toContainText('No session records found');
      expect(reads).toBeGreaterThan(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    });
  }
}
