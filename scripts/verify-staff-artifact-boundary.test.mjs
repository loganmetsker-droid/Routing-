import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyStaffArtifactBoundary } from './verify-staff-artifact-boundary.mjs';

async function fixture(customerCode = 'Customer dashboard', staffCode = 'Website requests /api/staff/organizations') {
  const root = await mkdtemp(path.join(tmpdir(), 'trovan-bundle-boundary-'));
  const customerDir = path.join(root, 'dist');
  const staffDir = path.join(root, 'dist-staff');
  await mkdir(path.join(customerDir, 'assets'), { recursive: true });
  await mkdir(path.join(staffDir, 'assets'), { recursive: true });
  await writeFile(path.join(customerDir, 'index.html'), '<title>TryTrovan</title><script src="/assets/main.js"></script>');
  await writeFile(path.join(staffDir, 'index.html'), '<title>Trovan Company Operations</title><meta name="robots" content="noindex, nofollow"><script src="/assets/main.js"></script>');
  await writeFile(path.join(customerDir, 'assets/main.js'), customerCode);
  await writeFile(path.join(staffDir, 'assets/main.js'), staffCode);
  return { customerDir, staffDir };
}

test('accepts separate customer and staff artifacts', async () => {
  await assert.doesNotReject(verifyStaffArtifactBoundary(await fixture()));
});

for (const [side, file, marker] of [
  ['customerDir', 'unused.js', 'x-trovan-support-capability'],
  ['customerDir', 'unused.mjs', '/api/staff/support-sessions'],
  ['customerDir', 'main.js.map', 'enrollment.fixture_first_owner'],
  ['staffDir', 'unused.js', 'Staff workspace · synthetic fixture'],
  ['staffDir', 'unused.bin', 'TROVAN_FIRST_OWNER_FIXTURE_ENABLED'],
  ['staffDir', 'enroll-first-owner-fixture.mjs', ''],
  ['customerDir', 'unused.bin', 'TROVAN_PROTECTED_REHEARSAL'],
  ['staffDir', 'unused.js', 'Simulated WorkOS code'],
  ['staffDir', 'desk.html', 'Trovan Staff · Local rehearsal'],
  ['customerDir', 'operator.js', 'rehearsal.staff_bound'],
  ['staffDir', 'desk.mjs', 'trovan_local_'],
  ['customerDir', 'access.js', 'TROVAN_PROTECTED_OPERATIONS'],
  ['staffDir', 'auth.js', 'TROVAN_PROTECTED_WORKOS_ENABLED'],
  ['customerDir', 'review.bin', 'protected.staff_bound'],
  ['staffDir', 'billing.js', 'TROVAN_FINANCE_BINDING_ENABLED'],
  ['customerDir', 'subscription.js', 'assisted_subscription_binding'],
  ['customerDir', 'identity.js', 'https://workos.example.test'],
]) {
  test(`rejects out-of-scope ${file} in ${side} even when unreferenced`, async () => {
    const dirs = await fixture();
    await writeFile(path.join(dirs[side], 'assets', file), marker);
    for (const target of ['production', 'staging']) {
      await assert.rejects(verifyStaffArtifactBoundary({ ...dirs, target }), /staff-only|fixture|source map|server-only/);
    }
  });
}

test('allows Staff support reads only in explicitly selected staging artifacts', async () => {
  const dirs = await fixture(undefined, 'Website requests /api/staff/organizations /api/staff/support-sessions');
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /production/);
  await assert.rejects(verifyStaffArtifactBoundary({ ...dirs, target: 'preview' }), /target/);
  await assert.doesNotReject(verifyStaffArtifactBoundary({ ...dirs, target: 'staging' }));
});

test('rejects symlinks rather than skipping or following extra content', async () => {
  const dirs = await fixture();
  await symlink('main.js', path.join(dirs.staffDir, 'assets', 'linked.js'));
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /symbolic link/);
});

test('rejects staff-only lead and organization code in the customer artifact', async () => {
  const dirs = await fixture('Website requests /api/staff/organizations');
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /customer artifact contains staff-only code/);
});

test('rejects missing staff workflow code and an indexable staff page', async () => {
  const dirs = await fixture('Customer dashboard', 'customer content');
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /staff artifact is missing required operator code/);
  await writeFile(path.join(dirs.staffDir, 'assets/main.js'), 'Website requests /api/staff/organizations');
  await writeFile(path.join(dirs.staffDir, 'index.html'), '<title>Trovan Company Operations</title>');
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /staff artifact must be noindex/);
});

test('rejects customer workspace chunks in the staff artifact', async () => {
  const dirs = await fixture('Customer dashboard', 'Website requests /api/staff/organizations DispatchBoardOpsPage');
  await assert.rejects(verifyStaffArtifactBoundary(dirs), /staff artifact contains customer workspace code/);
});
