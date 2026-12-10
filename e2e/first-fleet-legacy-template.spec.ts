import { expect, test, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

async function open(page: Page) {
  await preparePreviewSession(page, { role: 'dispatcher', resetPreviewState: false });
  await page.goto('/jobs?import=true');
  const dialog = page.getByRole('dialog', { name: 'Import Jobs', exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}
const state = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('trovan-preview-state-v2') || '{}').jobs || []);
const csv = (page: Page, content: string) => page.locator('input[type=file]').setInputFiles({
  name: 'synthetic-load.csv', mimeType: 'text/csv', buffer: Buffer.from(content),
});

test('populated fields from the old cargo template block the entire CSV before any job is written', async ({ page }) => {
  const dialog = await open(page), before = await state(page);
  for (const [column, value] of Object.entries({ weight: '450', volume: '2.4', palletLength: '48', palletWidth: '40', palletHeight: '52' })) {
    await csv(page, `customerName,deliveryAddress,${column}\nValid first row,Fixture A,\nOld cargo row,Fixture B,${value}`);
    const error = dialog.getByRole('alert');
    await expect(error).toContainText(`Job 2 has ambiguous cargo columns: ${column}.`);
    await expect(error).toContainText(/confirm the units and load scope/i);
    await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toBeDisabled();
    expect(await state(page)).toEqual(before);
  }
  await csv(page, 'customerName,deliveryAddress,weight,palletHeight,hazmat\nLegacy sample,Fixture,450,52,false');
  await expect(dialog.getByRole('alert')).toContainText('weight, palletHeight, hazmat');
  await expect(dialog.getByRole('alert')).toContainText(/verified class/i);
  await expect(dialog.getByRole('button', { name: 'Import jobs', exact: true })).toBeDisabled();
  expect(await state(page)).toEqual(before);
});

test('disambiguates CSV hazmat flags, accepts empty obsolete fields and verified measurements, and leaves JSON parsing unchanged', async ({ page }) => {
  const dialog = await open(page), before = await state(page);
  const submit = dialog.getByRole('button', { name: 'Import jobs', exact: true });
  for (const [column, flag] of [['hazmat', ' FALSE '], ['hazmat', '1'], ['hazmatClass', 'YES'], ['hazmatClass', '0']]) {
    await csv(page, `customerName,deliveryAddress,${column}\nOld flag,Fixture,${flag}`);
    await expect(dialog.getByRole('alert')).toContainText('Use hazmatClass with the verified class');
    await expect(submit).toBeDisabled();
  }
  await page.locator('input[type=file]').setInputFiles({ name: 'existing.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([{ customerName: 'JSON unchanged', deliveryAddress: 'Fixture',
      weight: 450, palletHeight: 52, routingRequirements: { hazmatClass: '1' } }])) });
  await expect(submit).toBeEnabled(); expect(await state(page)).toEqual(before);
  const name = 'Synthetic verified cargo';
  await csv(page, 'customerName,deliveryAddress,weight,volume,palletHeight,palletCount,palletHeightIn,palletWeightLb,hazmatClass\n' +
    name + ',Fixture,,,,1,52,450,1');
  await expect(dialog.getByText(name, { exact: true })).toBeVisible();
  await submit.press('Enter');
  await expect(page.getByText('Imported 1 job into the operator queue.')).toBeVisible();
  expect((await state(page)).find((job: { customerName: string }) => job.customerName === name)).toMatchObject({
    routingRequirements: { load: { palletHeightIn: 52, palletWeightLb: 450 }, hazmatClass: '1' },
  });
});
