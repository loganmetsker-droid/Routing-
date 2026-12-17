#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { captureTour } from './capture-product-tour.mjs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

const baseUrl = process.env.LAUNCH_MEDIA_BASE_URL || 'http://127.0.0.1:5197';
const tourOnly = process.argv.includes('--tour-only');
const outputRoot = path.resolve(tourOnly && process.env.TOUR_OUTPUT_DIR || 'frontend/public/marketing');

const desktopCaptures = [
  { route: '/dashboard', filename: 'product-dashboard.png' },
  { route: '/routing', filename: 'product-routing.png' },
  { route: '/dispatch', filename: 'product-dispatch.png' },
  { route: '/route-runs/route-alpha-001', filename: 'product-route-run.png' },
  { route: '/tracking', filename: 'product-tracking.png' },
  { route: '/pod', filename: 'product-proof.png' },
];

const mobileCaptures = [
  { route: '/driver/route-runs/route-alpha-001', filename: 'product-driver-mobile.png' },
  { route: '/track/demo-token', filename: 'product-customer-tracking-mobile.png' },
];

const responsiveScreenshotFiles = [
  ...desktopCaptures.map((capture) => capture.filename),
  ...mobileCaptures.map((capture) => capture.filename),
  'product-routing-all-routes.png',
  'product-routing-density.png',
  'product-routing-exceptions.png',
];

function absoluteUrl(route) {
  return new URL(route, baseUrl).toString();
}

async function primePage(page) {
  await page.addInitScript(() => {
    window.localStorage.setItem('trovan.theme.mode', 'light');
    window.localStorage.setItem('trovan.map.baseStyle', 'streets');
    window.localStorage.removeItem('trovan.shell.sidebarCollapsed');
  });
}

async function visit(page, route) {
  await page.goto(absoluteUrl(route), { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.locator('#root').waitFor({ state: 'visible', timeout: 10_000 });
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(900);
  const failed = await page.getByText('Workspace Failed To Render', { exact: false }).count();
  if (failed > 0) {
    throw new Error(`Workspace failed to render at ${route}`);
  }
}

async function captureScreenshots(browser) {
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });
  const desktopPage = await desktopContext.newPage();
  await primePage(desktopPage);
  for (const capture of desktopCaptures) {
    await visit(desktopPage, capture.route);
    await desktopPage.screenshot({ path: path.join(outputRoot, capture.filename) });
  }

  await visit(desktopPage, '/routing');
  const allRoutesButton = desktopPage.getByRole('button', { name: 'All routes', exact: true });
  if (await allRoutesButton.count() === 1) {
    await allRoutesButton.click();
    await desktopPage.waitForTimeout(700);
  }
  await desktopPage.screenshot({ path: path.join(outputRoot, 'product-routing-all-routes.png') });

  await visit(desktopPage, '/routing');
  const densityButton = desktopPage.getByRole('button', { name: 'Route density', exact: true });
  if (await densityButton.count() === 1) {
    await densityButton.click();
    await desktopPage.waitForTimeout(1200);
  }
  await desktopPage.screenshot({ path: path.join(outputRoot, 'product-routing-density.png') });

  await visit(desktopPage, '/routing');
  const exceptionsButton = desktopPage.getByRole('button', { name: 'Exceptions only', exact: true });
  if (await exceptionsButton.count() === 1) {
    await exceptionsButton.click();
    await desktopPage.waitForTimeout(1200);
  }
  await desktopPage.screenshot({ path: path.join(outputRoot, 'product-routing-exceptions.png') });
  await desktopContext.close();

  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });
  const mobilePage = await mobileContext.newPage();
  await primePage(mobilePage);
  for (const capture of mobileCaptures) {
    await visit(mobilePage, capture.route);
    await mobilePage.screenshot({ path: path.join(outputRoot, capture.filename) });
  }
  await mobileContext.close();
}

async function optimizeScreenshots() {
  for (const filename of responsiveScreenshotFiles) {
    const inputPath = path.join(outputRoot, filename);
    const stem = filename.replace(/\.png$/, '');
    for (const [suffix, maxWidth] of [['', 1440], ['-640', 640], ['-768', 768]]) {
      await sharp(inputPath)
        .resize({ width: maxWidth, withoutEnlargement: true })
        .webp({ quality: 82, smartSubsample: true, effort: 6 })
        .toFile(path.join(outputRoot, `${stem}${suffix}.webp`));
    }
  }
}

async function main() {
  mkdirSync(outputRoot, { recursive: true });
  const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader'] });
  try {
    await captureTour(browser, baseUrl, outputRoot);
    if (!tourOnly) {
      await captureScreenshots(browser);
      await optimizeScreenshots();
    }
  } finally {
    await browser.close();
  }
  console.log(`Launch media captured from ${baseUrl} into ${outputRoot}`);
}

await main();
