import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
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
