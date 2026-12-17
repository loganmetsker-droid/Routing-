import { expect, test } from '@playwright/test';
import { productTour } from '../frontend/src/pages/public-site/productTour';

const videoName = 'Trovan full route day product walkthrough video';
const mediaPath = '**/marketing/trovan-product-tour.mp4';

for (const viewport of [{ width: 1340, height: 860 }, { width: 390, height: 844 }]) {
  test(`public walkthrough seeks, plays and stays legible at ${viewport.width}px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport, hasTouch: viewport.width === 390, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      let mediaRequests = 0;
      page.on('request', request => { if (request.url().endsWith('/trovan-product-tour.mp4')) mediaRequests += 1; });
      await page.goto(new URL('/demo', test.info().project.use.baseURL).href);
      const video = page.getByLabel(videoName);
      await expect(page.locator('video')).toHaveCount(1);
      await expect(video).toBeInViewport();
      expect(mediaRequests).toBe(0);
      const jump = page.getByRole('button', { name: /Dispatch board/ });
      if (viewport.width === 390) await jump.tap();
      else { await jump.focus(); await page.keyboard.press('Enter'); await expect(jump).toBeFocused(); }
      await expect(jump).toHaveAttribute('aria-current', 'true');
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && Math.abs(v.currentTime - 10) < 0.15)).toBe(true);
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
      await expect(page.getByRole('link', { name: 'See pricing' })).toHaveAttribute('href', '/pricing');
      await expect(page.getByRole('link', { name: 'Sign in' }).first()).toHaveAttribute('href', '/login');
      const tabs = page.getByRole('tablist', { name: 'Product proof' });
      await tabs.getByRole('tab').first().focus();
      await page.keyboard.press('End');
      await expect(tabs.getByRole('tab').last()).toBeFocused();
      await expect(page.getByRole('tabpanel').getByRole('link')).toHaveAttribute('href', /\/platform\/proof$/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.textTracks[0].mode)).toBe('showing');
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.textTracks[0].cues?.length)).toBe(7);
      const timing = await video.evaluate((v: HTMLVideoElement) => ({
        duration: v.duration,
        cues: Array.from(v.textTracks[0].cues ?? []).map(c => ({ start: c.startTime, end: c.endTime, text: (c as VTTCue).text })),
      }));
      expect(timing.duration).toBeCloseTo(35.041667, 2);
      expect(timing.cues.every((c,i) => c.end <= timing.duration && c.end > c.start && (i === 0 || timing.cues[i-1].end === c.start))).toBe(true);
      expect(timing.cues[2]).toMatchObject({ start: 10, text: expect.stringContaining('Dispatch') });
      for (const [i, cue] of timing.cues.entries()) {
        const chapter = productTour.chapters[i];
        expect(cue).toMatchObject({ start: chapter.start, text: chapter.description });
        await expect(page.getByRole('region', {name:'Walkthrough transcript'}).getByText(cue.text, {exact:false})).toBeVisible();
        const button = page.getByRole('button', { name: new RegExp(chapter.title) });
        if (viewport.width === 390) await button.tap();
        else await button.press('Enter');
        await expect(button).toHaveAttribute('aria-current', 'true');
        await expect.poll(() => video.evaluate((v: HTMLVideoElement) =>
          !v.seeking && v.paused && (v.textTracks[0].activeCues?.[0] as VTTCue | undefined)?.text
        )).toBe(chapter.description);
      }
      await expect.poll(() => video.evaluate((v:HTMLVideoElement) => !v.seeking && Math.abs(v.currentTime-29.5)<.15)).toBe(true);
      await page.getByRole('button', {name:'Play walkthrough'}).click();
      await expect.poll(() => video.evaluate((v:HTMLVideoElement) => v.currentTime)).toBeGreaterThan(29.65);
    } finally { await context.close(); }
  });
}

test('homepage chapters seek the same recording and link directly to the transcript', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/');
  const chapters = page.getByRole('list', { name: 'Walkthrough chapters' });
  await expect(chapters.getByRole('button')).toHaveCount(7);
  const proof = chapters.getByRole('button', { name: /Proof of delivery/ });
  await proof.press('Enter');
  await expect(proof).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) =>
    !v.seeking && v.paused && (v.textTracks[0].activeCues?.[0] as VTTCue | undefined)?.text
  )).toBe(productTour.chapters[5].description);
  await page.getByRole('link', { name: 'Read the transcript' }).click();
  await expect(page).toHaveURL(/\/demo#walkthrough-transcript$/);
  await expect(page.getByRole('heading', { name: 'Walkthrough transcript' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('a missing caption file leaves playback and the transcript available', async ({ page }) => {
  await page.route('**/marketing/trovan-product-tour.vtt', route => route.abort());
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Play walkthrough' }).click();
  await expect(page.getByRole('status').filter({hasText: 'Captions unavailable'})).toBeVisible();
  await expect.poll(() => page.getByLabel(videoName).evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Pause walkthrough' }).click();
  await page.getByRole('link', { name: 'Read the transcript' }).click();
  await expect(page.getByRole('region', { name: 'Walkthrough transcript' })).toBeInViewport();
});

test('the transcript and product evidence remain usable when media is unavailable', async ({ page }) => {
  await page.route(mediaPath, route => route.abort());
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Play walkthrough' }).click();
  await expect(page.getByRole('status').filter({hasText:'Video unavailable'})).toBeVisible();
  await expect(page.getByRole('button', {name:/Dispatch board/})).toBeDisabled();
  await page.getByRole('link', {name:'Read the transcript'}).click();
  await expect(page.getByRole('region', {name:'Walkthrough transcript'}).getByText(/Proof of delivery shows/)).toBeVisible();
  await expect(page.getByRole('tabpanel').getByRole('img').first()).toBeVisible();
});

test('illustrative scenarios are not presented as testimonials in HTML or navigation', async ({ page, request }) => {
  const html = await request.get('/testimonials.html');
  expect(html.ok()).toBe(true);
  expect(await html.text()).toMatch(/<title>TryTrovan Operator Scenarios/);
  await page.goto('/');
  await page.getByRole('link', {name:'Operator scenarios', exact:true}).click();
  await expect(page).toHaveTitle(/Operator Scenarios/i);
  await expect(page.getByRole('heading', {name:/Operator scenarios for route-day problems/i})).toBeVisible();
});
