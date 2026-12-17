import { expect, test } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

// These tests exercise the UI's response to a rejected persistence operation in
// the local preview adapter. They do not establish hosted training completion.
const progressKey = 'trovan.preview.onboarding-progress.v1';

for (const lesson of [
  { role: 'owner', path: '/academy/start-here', width: 1440, moduleKey: 'start-here', submit: 'Submit knowledge check',
    answers: ['The customer Champion', 'One 30-minute readiness review'] },
  { role: 'driver', path: '/driver/help', width: 390, moduleKey: 'driver-quick-start', submit: 'Complete Driver Quick Start',
    answers: ['At the stop before departure', 'Use the exception path and notify Dispatch'] },
] as const) {
  test(`${lesson.role}: an unsaved assessment is not complete; retry keeps answers and survives reload`, async ({ page }, info) => {
    await page.setViewportSize({ width: lesson.width, height: 900 });
    await preparePreviewSession(page, { role: lesson.role });
    await page.addInitScript(key => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === key && value.includes('"COMPLETED"') && !sessionStorage.getItem('allow-test-save')) {
          throw new Error('Synthetic save failure');
        }
        set.call(this, name, value);
      };
    }, progressKey);
    await page.goto(lesson.path);
    for (const answer of lesson.answers) await page.getByRole('radio', { name: answer }).check();
    const submit = page.getByRole('button', { name: lesson.submit });
    await submit.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: /could not confirm your progress was saved/i })).toBeVisible();
    await expect(page.getByText(/Lesson complete\.|Training complete ·|Score: 100%/)).toHaveCount(0);
    await submit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('unsaved-assessment.png') });
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key) || '[]'), progressKey))
      .not.toContainEqual(expect.objectContaining({ moduleKey: lesson.moduleKey, status: 'COMPLETED' }));
    for (const answer of lesson.answers) await expect(page.getByRole('radio', { name: answer })).toBeChecked();
    await page.evaluate(() => sessionStorage.setItem('allow-test-save', '1'));
    await submit.press('Enter');
    await expect(page.getByText(/Lesson complete\.|Training complete ·/).last()).toBeVisible();
    await page.reload();
    await expect(page.getByText(/^(Complete|Training complete) · 100%$/)).toBeVisible();
  });

  test(`${lesson.role}: unavailable video offers a keyboard path to written steps`, async ({ page }, info) => {
    await page.setViewportSize({ width: lesson.width, height: 900 });
    await preparePreviewSession(page, { role: lesson.role });
    await page.route('**/training/*.mp4', route => route.abort());
    await page.goto(lesson.path);
    const message = page.getByRole('status').filter({ hasText: 'Video unavailable' });
    await expect(message).toBeVisible();
    await expect(page.getByRole('button', { name: /^0:00 ·/ })).toBeDisabled();
    await message.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('training-media-fallback.png') });
    await message.getByRole('link', { name: 'Read the written instructions' }).press('Enter');
    await expect(page.getByRole('heading', { name: lesson.role === 'driver' ? 'Start the assigned Driver route' : 'Assign the Customer Champion' })).toBeInViewport();
  });
}

test('the written instructions link opens the intended procedure, with keyboard focus at its heading', async ({ page }) => {
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/academy/route-operations');
  await page.getByRole('link', { name: 'Follow the written steps' }).press('Enter');
  await expect(page).toHaveURL(/\/academy\/guide#guide-import-jobs$/);
  const target = page.getByRole('heading', { name: 'Import and validate one representative route day' });
  await expect(target).toBeInViewport();
  await expect(target).toBeFocused();
});

test('driver help offers working troubleshooting without crossing into the dispatcher workspace', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await preparePreviewSession(page, { role: 'driver' });
  await page.goto('/driver/help');
  await page.getByRole('link', { name: /troubleshooting/i }).press('Enter');
  await expect(page.getByRole('textbox', { name: 'Search the Trovan knowledge base' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Search the Trovan knowledge base' }).fill('proof will not save');
  await expect(page.getByText('Arrival, departure, or proof will not save', { exact: true })).toBeVisible();
});

test('the route lesson opens Import Jobs directly and the guide matches the real two-stop file', async ({ page }, info) => {
  await page.setViewportSize({ width: 820, height: 1024 });
  await preparePreviewSession(page, { role: 'dispatcher' });
  await page.goto('/academy/route-operations');
  await page.getByRole('link', { name: 'Import the pilot route day' }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Import Jobs' });
  await expect(dialog).toBeVisible();
  await page.locator('input[type=file]').setInputFiles('e2e/fixtures/first-fleet-jobs.csv');
  await expect(dialog.getByText('2 rows ready')).toBeVisible();
  await expect(dialog.getByText('Coordinates supplied')).toHaveCount(2);
  await dialog.screenshot({ path: info.outputPath('operator-training-import.png') });
  // Training a user on the controls must not silently submit their file.
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(dialog).toHaveCount(0);
});

test('a failed first visit does not repeatedly write progress while the driver is reading', async ({ page }) => {
  await preparePreviewSession(page, { role: 'driver' });
  await page.addInitScript(key => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) {
        // A second automatic write would succeed and hide the first failure.
        const writes = Number(sessionStorage.getItem('training-test-writes') || 0) + 1;
        set.call(sessionStorage, 'training-test-writes', String(writes));
        if (writes === 1) throw new Error('Synthetic first-write failure');
      }
      set.call(this, name, value);
    };
  }, progressKey);
  await page.goto('/driver/help');
  await expect(page.getByRole('alert').filter({ hasText: /could not confirm your progress was saved/i })).toBeVisible();
  await page.getByRole('button', { name: /Capture complete proof/ }).press('Enter');
  await expect(page.getByRole('button', { name: /Capture complete proof/ })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => sessionStorage.getItem('training-test-writes'))).toBe('1');
});
