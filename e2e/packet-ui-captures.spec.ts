import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const captureRoot = path.join(process.cwd(), '.tmp', 'playwright', 'packet-ui-captures');

const viewports = [
  { slug: 'desktop', width: 1440, height: 960 },
  { slug: 'tablet', width: 834, height: 1112 },
  { slug: 'mobile', width: 390, height: 844 },
];

const routes = [
  { slug: 'customers', path: '/customers', heading: 'Customers' },
  { slug: 'drivers', path: '/drivers', heading: 'Drivers' },
  { slug: 'proof-of-delivery', path: '/pod', heading: 'Proof of Delivery' },
];

test('captures the Terra UI packet at desktop, tablet, and mobile sizes', async ({ page }) => {
  mkdirSync(captureRoot, { recursive: true });

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    for (const route of routes) {
      await page.goto(route.path, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: route.heading, exact: true })).toBeVisible();
      await page.screenshot({ path: path.join(captureRoot, `${route.slug}-${viewport.slug}.png`), fullPage: false });
    }
  }
});

test('captures the affected customer dialog and dark appearance', async ({ page }) => {
  mkdirSync(captureRoot, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 960 });

  await page.goto('/customers', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Add Customer' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.screenshot({ path: path.join(captureRoot, 'customers-add-dialog-desktop.png'), fullPage: false });

  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await page.screenshot({ path: path.join(captureRoot, 'customers-dark-desktop.png'), fullPage: false });
});
