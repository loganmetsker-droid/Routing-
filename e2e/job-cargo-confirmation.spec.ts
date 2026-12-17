import { expect, test, type Locator, type Page } from '@playwright/test';
import { preparePreviewSession } from './helpers/preview-session';

const load = { palletCount: 3, palletLengthIn: 46, palletWidthIn: 42, palletHeightIn: 55, palletWeightLb: 940.5, stackable: false };
const genericLoad = { ...load, palletCount: 1, palletWeightLb: 500, stackable: true };
const profile = { id: '10000000-0000-4000-8000-000000000007', name: 'Chilled crate', load };
const initial = { id: '10000000-0000-4000-8000-000000000009', revision: 4, customerName: 'Crate customer', deliveryAddress: '22 Warehouse Lane',
  status: 'pending', routingRequirements: { load: genericLoad } };
const confirmed = { ...initial, revision: 5, cargoVerified: true, routingRequirements: { load } };
const confirmEndpoint = `**/api/jobs/${initial.id}/confirm-cargo`;
const envelope = (data: unknown) => ({ data, meta: { request_id: 'cargo-fixture', timestamp: '2026-12-10T01:00:00Z', warnings: [] }, error: null });

async function openJob(page: Page, role: 'viewer' | 'owner' | 'dispatcher', snapshot: () => object, mobile = false, otherJobs: object[] = []) {
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  await preparePreviewSession(page, { role, authToken: 'synthetic-cargo' });
  await page.route('**/api/auth/me', route => route.fulfill({ json: envelope({ user: {
    id: 'local-user', role, roles: [role.toUpperCase()], organizationId: 'local-fleet',
  } }) }));
  await page.route('**/api/jobs', route => route.fulfill({ json: envelope({ items: [snapshot(), ...otherJobs], total: 1 + otherJobs.length }) }));
  await page.route('**/api/customers', route => route.fulfill({ json: envelope({ items: [], total: 0 }) }));
  await page.goto('/jobs?dataMode=live');
  const button = page.getByRole('button', { name: `View job ${initial.id}` });
  await button.focus(); await page.keyboard.press('Enter');
  return page.getByRole('region', { name: 'Cargo confirmation' });
}

async function enterLoad(panel: Locator, page: Page) {
  for (const [name, value] of [
    ['Number of pallets', '3'], ['Length per pallet (in)', '46'], ['Width per pallet (in)', '42'],
    ['Height per pallet (in)', '55'], ['Weight per pallet (lb)', '940.5'],
  ]) {
    const field = panel.getByRole('spinbutton', { name });
    await expect(field).toHaveValue('');
    await field.fill(value);
  }
  await expect(panel.getByRole('button', { name: /Confirm measured cargo|Approve fleet profile/ })).toBeDisabled();
  await panel.getByRole('combobox', { name: 'Stacking' }).click();
  await page.getByRole('option', { name: 'Do not stack' }).click();
}

test('dispatcher enters actual measurements and waits for a matching saved revision', async ({ page }) => {
  let state: object = initial;
  const writes: unknown[] = [];
  let permitRead!: () => void;
  const readGate = new Promise<void>(resolve => { permitRead = resolve; });
  await page.route(confirmEndpoint, async route => {
    writes.push(route.request().postDataJSON());
    await readGate;
    state = confirmed;
    await route.fulfill({ json: envelope({ job: confirmed }) });
  });
  const panel = await openJob(page, 'dispatcher', () => state, true);
  await expect(panel).toContainText('Cargo not confirmed');
  await panel.getByRole('button', { name: 'Enter measured cargo' }).click();
  await enterLoad(panel, page);
  const save = panel.getByRole('button', { name: 'Confirm measured cargo' });
  await save.focus(); await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: 'Saving and checking…' })).toBeDisabled();
  await page.keyboard.press('Enter');
  expect(writes).toEqual([{ expectedRevision: 4, source: 'measured', load }]);
  permitRead();
  await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
  await expect(panel).toContainText('This does not release it for dispatch');
  await expect(panel).toContainText('46 × 42 × 55 in each');
  await panel.scrollIntoViewIfNeeded();
  expect(await panel.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: '.tmp/playwright/cargo-confirmation-mobile.png' });
});

test('a single Escape after cargo readback lets the dispatcher open the next job', async ({ page }) => {
  const next = { ...initial, id: '10000000-0000-4000-8000-000000000010', customerName: 'Second customer' };
  let state: object = initial;
  let saves = 0;
  await page.route(confirmEndpoint, async route => {
    saves++;
    state = confirmed;
    await route.fulfill({ json: envelope({ job: confirmed }) });
  });
  const panel = await openJob(page, 'dispatcher', () => state, false, [next]);
  await panel.getByRole('button', { name: 'Enter measured cargo' }).click();
  await enterLoad(panel, page);
  await panel.getByRole('button', { name: 'Confirm measured cargo' }).press('Enter');
  await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
  // Don't wait for the dialog's periodic focus trap to mask lost focus.
  expect(await panel.getByRole('status').evaluate(el => el === document.activeElement)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: `View job ${next.id}`, exact: true }).press('Enter');
  await expect(page.getByRole('dialog')).toContainText(next.customerName);
  await expect(panel).toContainText('Cargo not confirmed');
  expect(saves).toBe(1);
});

test('owner approves a fleet profile; applying it requires a separate job decision', async ({ page }) => {
  let state: object = { ...initial, status: 'unscheduled' };
  const profiles: typeof profile[] = [];
  const creations: unknown[] = [], confirmations: unknown[] = [];
  await page.route('**/api/jobs/cargo-profiles', async route => {
    if (route.request().method() === 'POST') {
      creations.push(route.request().postDataJSON()); profiles.push(profile);
      return route.fulfill({ json: envelope({ profile }) });
    }
    return route.fulfill({ json: envelope({ items: profiles, total: profiles.length }) });
  });
  await page.route(confirmEndpoint, route => {
    confirmations.push(route.request().postDataJSON()); state = confirmed;
    return route.fulfill({ json: envelope({ job: confirmed }) });
  });
  const panel = await openJob(page, 'owner', () => state);
  await panel.getByRole('button', { name: 'Use an approved fleet profile' }).click();
  await expect(panel).toContainText('No approved profiles yet');
  await panel.getByRole('button', { name: 'Create a fleet profile' }).click();
  await panel.getByRole('textbox', { name: 'Fleet profile name' }).fill(profile.name);
  await enterLoad(panel, page);
  await panel.getByRole('button', { name: 'Approve fleet profile' }).click();
  await expect(panel).toContainText('Confirm separately to use it for this job');
  await expect(panel).toContainText('46 × 42 × 55 in each');
  expect(creations).toEqual([{ name: profile.name, load }]);
  expect(confirmations).toEqual([]);
  await panel.getByRole('button', { name: 'Confirm cargo from profile' }).click();
  await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
  expect(confirmations).toEqual([{ expectedRevision: 4, source: 'fleet_profile', profileId: profile.id }]);
});

test('revision conflict and unmatched readback require review, never automatic resend', async ({ page }) => {
  let state: object = initial;
  const revisions: number[] = [];
  await page.route('**/api/jobs/cargo-profiles', route => route.fulfill({ json: envelope({ items: [profile], total: 1 }) }));
  await page.route(confirmEndpoint, route => {
    revisions.push(route.request().postDataJSON().expectedRevision);
    if (revisions.length === 1) {
      state = { ...initial, revision: 9 };
      return route.fulfill({ status: 409, json: { message: 'Job was changed by another operator.' } });
    }
    state = { ...initial, revision: 10, cargoVerified: true };
    return route.fulfill({ json: envelope({ job: { ...confirmed, revision: 10 } }) });
  });
  const panel = await openJob(page, 'dispatcher', () => state);
  const chooseProfile = async () => {
    await panel.getByRole('button', { name: 'Use an approved fleet profile' }).click();
    await expect(panel.getByRole('button', { name: 'Create a fleet profile' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Confirm cargo from profile' })).toBeDisabled();
    await panel.getByRole('combobox', { name: 'Approved fleet profile' }).click();
    await page.getByRole('option', { name: profile.name }).click();
    await panel.getByRole('button', { name: 'Confirm cargo from profile' }).click();
  };
  await chooseProfile();
  await expect(panel.getByRole('alert')).toContainText('changed by another operator');
  await expect(panel.getByRole('button', { name: 'Confirm cargo from profile' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Refresh this job' }).click();
  expect(revisions).toEqual([4]);
  await chooseProfile();
  await expect(panel.getByRole('alert')).toContainText('A fresh Jobs read did not match');
  await expect(panel).toContainText('Cargo change has not been verified');
  await expect(panel.getByText(/Confirmed cargo was read back/)).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Confirm cargo from profile' })).toHaveCount(0);
  expect(revisions).toEqual([4, 9]);
});

test('server rejects mixed groups without clearing the operator input', async ({ page }) => {
  await page.route(confirmEndpoint, route => route.fulfill({ status: 400,
    json: { message: 'This load contains different pallet groups. No measurements were changed.' } }));
  const panel = await openJob(page, 'dispatcher', () => initial);
  await panel.getByRole('button', { name: 'Enter measured cargo' }).click();
  await enterLoad(panel, page);
  await panel.getByRole('button', { name: 'Confirm measured cargo' }).click();
  await expect(panel.getByRole('alert')).toContainText('different pallet groups');
  await expect(panel.getByRole('spinbutton', { name: 'Weight per pallet (lb)' })).toHaveValue('940.5');
  await expect(panel).toContainText('Cargo not confirmed');
});

const mixed = [
  { id: 'a', label: 'Glass jars', quantity: 2, lengthIn: 42, widthIn: 38, heightIn: 50, weightLb: 800,
    stackable: false, fragile: true, rotationAllowed: false, compatibilityTags: ['food'], incompatibleWithTags: ['chemicals'] },
  { id: 'b', label: 'Folded boxes', quantity: 1, lengthIn: 48, widthIn: 40, heightIn: 35, weightLb: 190,
    stackable: true, maxStackLevels: 2 },
];
for (const changed of [false, true]) {
  test(`operator reviews every saved group; fresh manifest ${changed ? 'mismatch blocks confirmation' : 'matches'}`, async ({ page }) => {
    const snapshot = { ...initial, routingRequirements: { load: { ...genericLoad, palletGroups: mixed } } };
    let state: object = snapshot;
    const writes: unknown[] = [];
    await page.route(confirmEndpoint, route => {
      writes.push(route.request().postDataJSON());
      const receipt = { ...snapshot, revision: 5, cargoVerified: true };
      state = changed ? { ...receipt, routingRequirements: { load: { palletGroups: [
        { ...mixed[0], incompatibleWithTags: [] }, mixed[1],
      ] } } } : receipt;
      return route.fulfill({ json: envelope({ job: receipt }) });
    });
    const panel = await openJob(page, 'dispatcher', () => state);
    await expect(panel.getByRole('button', { name: 'Enter measured cargo' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Use an approved fleet profile' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Review pallet groups' }).click();
    const rows = panel.getByRole('list', { name: 'Saved pallet groups' }).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Glass jars');
    await expect(rows.nth(0)).toContainText('2 pallets · 42 × 38 × 50 in (L × W × H) · 800 lb each');
    await expect(rows.nth(0)).toContainText('Fragile: Yes · Rotation: Not allowed');
    await expect(rows.nth(0)).toContainText('Compatibility tags: food · Incompatible with: chemicals');
    await expect(rows.nth(1)).toContainText('Folded boxes');
    await expect(rows.nth(1)).toContainText('1 pallet · 48 × 40 × 35 in (L × W × H) · 190 lb each');
    await expect(rows.nth(1)).toContainText('Stacking: Stackable · Maximum levels: 2');
    await expect(rows.nth(1)).toContainText('Fragile: Not specified · Rotation: Not specified');
    expect(writes).toEqual([]);
    await panel.getByRole('button', { name: 'Confirm reviewed pallet groups' }).focus();
    await page.keyboard.press('Enter');
    if (changed) {
      await expect(panel.getByRole('alert')).toContainText('A fresh Jobs read did not match');
      await expect(panel.getByText(/Confirmed cargo was read back/)).toHaveCount(0);
    } else {
      await expect(panel).toContainText('Confirmed cargo was read back from Jobs');
      await expect(panel.getByRole('listitem')).toHaveCount(2);
      await expect(panel.getByText(/500 lb each/)).toHaveCount(0);
    }
    expect(writes).toEqual([{ source: 'manifest', expectedRevision: 4 }]);
  });
}

test('unknown stacking is neither a non-stackable decision nor a confirmable manifest', async ({ page }) => {
  const panel = await openJob(page, 'owner', () => ({ ...initial,
    routingRequirements: { load: { palletGroups: [mixed[0], { ...mixed[1], stackable: null }] } },
  }));
  await expect(panel.getByRole('alert')).toContainText('incomplete or unsupported');
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(panel.getByText('Do not stack', { exact: true })).toHaveCount(0);
});

test('groups with matching dimensions but different handling still require per-group review', async ({ page }) => {
  const panel = await openJob(page, 'dispatcher', () => ({ ...initial, routingRequirements: { load: {
    palletGroups: [mixed[0], { ...mixed[0], id: 'c', label: 'Non-food load', compatibilityTags: ['chemicals'] }],
  } } }));
  await expect(panel.getByRole('button', { name: 'Review pallet groups' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Enter measured cargo' })).toHaveCount(0);
});

test('viewer can inspect live cargo but cannot make decisions', async ({ page }) => {
  const panel = await openJob(page, 'viewer', () => confirmed);
  await expect(panel).toContainText('Cargo confirmed for this job');
  await expect(panel.getByRole('button')).toHaveCount(0);
});

test('preview mode has no cargo approval actions', async ({ page }) => {
  await preparePreviewSession(page, { role: 'owner' });
  let writes = 0;
  await page.route('**/api/jobs/**/*cargo*', route => { writes++; return route.abort(); });
  await page.goto('/jobs');
  await page.getByRole('button', { name: /^View job/ }).first().click();
  const panel = page.getByRole('region', { name: 'Cargo confirmation' });
  await expect(panel).toContainText('Preview only');
  await expect(panel.getByRole('button')).toHaveCount(0);
  expect(writes).toBe(0);
});
