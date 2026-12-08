import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL || '');
  expect(origin.hostname).toBe('127.0.0.1');
  await page.route('**/*', route => {
    if (route.request().method() === 'GET' && new URL(route.request().url()).origin === origin.origin) {
      return route.fallback();
    }
    return route.abort();
  });
});

for (const [entry, plan, cta, requestType] of [
  ['/', 'Launch', 'Request Launch setup', 'Implementation planning'],
  ['/pricing', 'Scale', 'Book ROI walkthrough', 'Book demo'],
  ['/pricing', 'Enterprise', 'Request enterprise security review', 'Security review'],
] as const) {
  test(`${plan} selection carries editable context into the request`, async ({ page }) => {
    const payloads: Array<{ requestType: string; notes: string }> = [];
    await page.route('**/api/marketing-leads', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      payloads.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { id: 'local-plan-inquiry-fixture' } });
    });
    await page.goto(entry);
    await page.getByRole('button', { name: cta, exact: true }).click();
    const form = page.getByRole('dialog', { name: /Talk to Trovan/i });
    await expect(form.getByRole('combobox', { name: /Request type/i })).toContainText(requestType);
    const notes = form.getByLabel('Optional notes');
    const supplied = `Interested in the ${plan} pilot.`;
    await expect(notes).toHaveValue(supplied);
    const edited = `${supplied} Please email the fleet manager.`;
    await notes.fill(edited);
    await form.getByRole('textbox', { name: /^Name\b/ }).fill('Synthetic Operator');
    await form.getByLabel(/Work email/).fill('operator@example.test');
    await form.getByLabel(/Company/).fill('Synthetic Fleet');
    await form.getByRole('combobox', { name: /Fleet size/i }).click();
    await page.getByRole('option', { name: '5–15', exact: true }).click();
    await form.getByRole('button', { name: 'Send request' }).click();
    await expect(form.getByTestId('request-success')).toBeVisible();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({ requestType, notes: edited });
  });
}

test('ROI caps failed deliveries at the weekly stops and uses individual route runs for break-even', async ({ page }) => {
  await page.goto('/pricing');
  const calculator = page.getByTestId('roi-calculator');
  await calculator.getByLabel('Routes per day').fill('0');
  await expect(calculator).toContainText('Based on 0 weekly stops');
  const avoided = calculator.getByText('Avoided failed-delivery cost', { exact: true }).locator('..');
  await expect(avoided).toContainText('$0');
  await expect(calculator).toContainText('needs route data');

  // 3 routes × 1 day × 1 stop: at most three $100 losses per week.
  // At $100 saved per route run, it takes 9 runs (not 9 operating days)
  // to recover Scale's $899 monthly subscription.
  for (const [field, value] of [
    ['Routes per day', '3'], ['Delivery days per week', '1'], ['Stops per route', '1'],
    ['Estimated minutes saved per route', '0'], ['Estimated miles saved per route', '0'],
    ['Failed delivery cost', '100'], ['Failed deliveries avoided per week', '7'],
  ]) {
    await calculator.getByLabel(field, { exact: true }).fill(value);
  }
  await expect(avoided).toContainText('$1,299');
  await expect(calculator.getByRole('alert').filter({ hasText: /capped at 3 weekly stops/i })).toBeVisible();
  await expect(calculator).toContainText('9 route runs');
});
