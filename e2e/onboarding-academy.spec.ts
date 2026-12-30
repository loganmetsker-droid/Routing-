import { expect, test } from '@playwright/test';
import { implementationGuideSections } from '../shared/contracts/implementationGuide';
import { preparePreviewSession } from './helpers/preview-session';

test.describe('Trovan self-service onboarding', () => {
  test('public support search and launch docket downloads are real', async ({ page, request }) => {
    await page.goto('/support');
    await expect(page.getByRole('heading', { name: /Common questions, answered clearly/i })).toBeVisible();
    await page.getByRole('textbox', { name: /Search the Trovan knowledge base/i }).fill('provider-backed');
    await expect(page.getByText('1 answer found')).toBeVisible();
    await expect(page.getByText(/What does provider-backed mean/i)).toBeVisible();
    await page.getByRole('textbox', { name: /Search the Trovan knowledge base/i }).fill('CSV import rejects the file');
    await expect(page.getByText('CSV import rejects the file', { exact: true })).toBeVisible();

    await page.goto('/resources/downloads');
    await expect(page.getByRole('heading', { name: /Everything a customer needs to implement Trovan/i })).toBeVisible();
    const docket = await request.get('/downloads/trovan-customer-launch-docket-v1.zip');
    const pdf = await request.get('/downloads/trovan-customer-launch-docket-v1.pdf');
    expect(docket.ok()).toBe(true);
    expect(pdf.ok()).toBe(true);
    expect((await docket.body()).length).toBeGreaterThan(10_000);
    expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF');
  });

  test('Owner can use all eight stages, 21 procedures, pictures, Q&A, and troubleshooting', async ({ page, request }) => {
    await preparePreviewSession(page, { role: 'owner' });
    await page.goto('/academy/guide');
    await expect(page.getByRole('heading', { name: /Click-by-click launch instructions/i })).toBeVisible();
    await expect(page.getByRole('navigation', { name: /Implementation guide index/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Start-to-finish program index/i })).toBeVisible();
    await expect(page.getByTestId('implementation-stage')).toHaveCount(8);
    await expect(page.locator('[id^="guide-"]')).toHaveCount(21);
    await expect(page.getByText(/Choose the format that works for you/i)).toBeVisible();
    await expect(page.getByRole('heading', { name: /Assign the Customer Champion/i })).toBeVisible();
    await expect(page.getByRole('img', { name: /Academy overview with the Launch readiness panel/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Common Q&A/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Troubleshooting', exact: true })).toBeVisible();
    await expect(page.getByText('Cargo confirmation → Enter measured cargo or Use an approved fleet profile', { exact: false })).toBeVisible();
    await expect(page.getByText('Stop signatures → Required or Not required → Save signature requirements', { exact: false })).toBeVisible();

    await page.getByRole('textbox', { name: /Search written implementation guide/i }).fill('proof will not save');
    const troubleshootingItem = page.getByText('Arrival, departure, or proof will not save', { exact: true });
    await expect(troubleshootingItem).toBeVisible();
    await troubleshootingItem.click();
    await expect(page.getByText(/Network interruption, missing required field/i)).toBeVisible();

    for (const src of new Set(implementationGuideSections.map((section) => section.screenshot.src))) {
      const image = await request.get(src);
      expect(image.ok(), `${src} should load`).toBe(true);
      expect(image.headers()['content-type']).toMatch(/^image\//);
      expect((await image.body()).length).toBeGreaterThan(1_000);
    }
  });

  test('Owner completes a versioned Academy lesson and sees persisted progress', async ({ page }) => {
    await preparePreviewSession(page, { role: 'owner' });
    await page.goto('/academy');
    await expect(page.getByRole('heading', { name: 'Academy', exact: true })).toBeVisible();
    await expect(page.getByText(/activities may come from different route days/)).toBeVisible();
    await expect(page.getByRole('link', { name: /Download launch docket/i })).toHaveAttribute('href', /trovan-customer-launch-docket-v1\.zip/);

    await page.getByRole('link', { name: /^Watch video$/ }).first().click();
    await expect(page.getByRole('heading', { name: /Start here: own the rollout/i })).toBeVisible();
    await expect(page.locator('video source')).toHaveAttribute('src', /start-here\.mp4/);
    await expect(page.locator('track[kind="captions"]')).toHaveAttribute('src', /start-here\.vtt/);
    await expect(page.getByRole('button', { name: /0:00 · How customer-led implementation works/i })).toBeVisible();
    await page.getByRole('button', { name: /0:22 · Champion ownership and team roles/i }).press('Enter');
    await expect.poll(() => page.locator('#training-video').evaluate((video: HTMLVideoElement) => video.textTracks[0].activeCues?.[0] && (video.textTracks[0].activeCues[0] as VTTCue).text)).toMatch(/Champion must be an Owner or Admin/);
    await page.getByRole('radio', { name: 'The customer Champion' }).check();
    await page.getByRole('radio', { name: 'One 30-minute readiness review' }).check();
    await page.getByRole('button', { name: /Submit knowledge check/i }).click();
    await expect(page.getByText(/Passed with 100%/i)).toBeVisible();

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('trovan.preview.onboarding-progress.v1') || '[]'));
    expect(stored).toEqual(expect.arrayContaining([expect.objectContaining({ moduleKey: 'start-here', status: 'COMPLETED', score: 100, contentVersion: '1.2.0' })]));
    await page.getByRole('link', { name: /Back to Academy/i }).click();
    await expect(page.getByRole('link', { name: 'Review video' }).first()).toBeVisible();
  });

  test('route-day lesson reviews the import first and requires a safe correction before passing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await preparePreviewSession(page, { role: 'owner' });
    await page.goto('/academy/route-operations');
    const procedures = page.locator('#guide-import-jobs, #guide-review-import, #guide-plan-route');
    await expect(procedures).toHaveCount(3);
    expect(await procedures.evaluateAll(nodes => nodes.map(node => node.id))).toEqual([
      'guide-import-jobs', 'guide-review-import', 'guide-plan-route',
    ]);

    const answer = (name: string) => page.getByRole('radio', { name, exact: true }).press('Space');
    const submit = page.getByRole('button', { name: 'Submit knowledge check' });
    await answer('Correct or validate the locations');
    await answer('A provider-backed route with blockers resolved');
    await answer('Confirm the matching profile on this job and reopen it to check the load');
    await expect(submit).toBeDisabled();
    await answer('Send the existing draft and tell the driver');
    await submit.press('Enter');
    await expect(page.getByText(/Score: 75%/)).toBeVisible();
    await expect(page.getByText(/A blank signature choice/)).toBeVisible();
    await answer('Save each stop’s decision, reopen the job, then solve again');
    await submit.press('Enter');
    await expect(page.getByText('Passed with 100%. Lesson complete.')).toBeVisible();
    await page.reload();
    await expect(page.getByText('Complete · 100%', { exact: true })).toBeVisible();
  });

  test('route-day lesson preserves prior completion when opened for review', async ({ page }) => {
    await preparePreviewSession(page, { role: 'owner' });
    const progressKey = 'trovan.preview.onboarding-progress.v1';
    const completed = {
      moduleKey: 'route-operations', contentVersion: '1.2.0', status: 'COMPLETED', score: 100,
      signoffAcknowledged: false, startedAt: '2026-08-20T12:00:00.000Z',
      completedAt: '2026-08-20T12:40:00.000Z', updatedAt: '2026-08-20T12:40:00.000Z',
    };
    await page.goto('/academy');
    await page.evaluate(({ key, record }) => localStorage.setItem(key, JSON.stringify([record])),
      { key: progressKey, record: completed });
    await page.goto('/academy/route-operations');
    await expect(page.getByText('Complete · 100%', { exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: /Confirm the matching profile/ })).toBeVisible();
    await page.getByRole('link', { name: /Back to Academy/i }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Academy', exact: true })).toBeVisible();
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key) || '[]'), progressKey)).toEqual([completed]);
  });

  test('Driver Quick Start is mobile-safe and captioned', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await preparePreviewSession(page, { role: 'driver' });
    await page.goto('/driver/help');
    await expect(page.getByRole('heading', { name: 'Driver Quick Start' })).toBeVisible();
    await expect(page.locator('track[kind="captions"]')).toHaveAttribute('src', /driver-quick-start\.vtt/);
    const metrics = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(metrics.scroll).toBeLessThanOrEqual(metrics.client + 1);
  });

  test('written team setup opens the matching video instruction without autoplay', async ({ page }) => {
    await preparePreviewSession(page, { role: 'owner' });
    await page.goto('/academy/guide');
    const team = page.locator('#guide-configure-team');
    await expect(team.getByText(/Check Invitation records/)).toBeVisible();
    await team.getByRole('link', { name: 'Watch matching video' }).press('Enter');
    await expect(page).toHaveURL(/workspace-setup\?procedure=configure-team#training-video/);
    const video = page.locator('#training-video');
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => [Math.floor(node.currentTime), node.paused])).toEqual([40, true]);
    await expect(video).toBeInViewport();
    await expect(page.getByRole('button', { name: /Invite users and assign roles/ })).toHaveAttribute('aria-pressed', 'true');
  });

  for (const [lesson, title, phrase, width] of [
    ['workspace-setup', 'Invite users and assign roles', 'Invite users with the least privileged role', 820],
    ['route-operations', 'Monitor execution, exceptions, and proof', 'During execution, monitor stop status', 1440],
    ['driver-quick-start', 'Capture complete proof', 'capture every required proof item', 390],
    ['go-live', 'Submit signoff and request review', 'submit the final knowledge check', 1440],
    ['viewer-basics', 'Inspect proof of delivery', 'Use Proof of Delivery', 390],
  ] as const) {
    test(`${lesson}: chapter starts with its caption and follows native seeking`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await preparePreviewSession(page, { role: lesson === 'driver-quick-start' ? 'driver' : lesson === 'viewer-basics' ? 'viewer' : 'owner' });
      await page.goto(lesson === 'driver-quick-start' ? '/driver/help' : `/academy/${lesson}`);
      const chapter = page.getByRole('button', { name: new RegExp(title) });
      await chapter.press('Enter');
      const video = page.locator('#training-video');
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) =>
        (node.textTracks[0].activeCues?.[0] as VTTCue | undefined)?.text ?? '')).toContain(phrase);
      await expect(chapter).toHaveAttribute('aria-pressed', 'true');
      await video.evaluate((node: HTMLVideoElement) => { node.pause(); node.currentTime = 2; });
      await expect(page.getByRole('button', { name: /^0:00 ·/ })).toHaveAttribute('aria-pressed', 'true');
    });
  }
});
