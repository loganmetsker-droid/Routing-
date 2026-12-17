import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const frontendRoot = path.resolve(path.dirname(scriptPath), '../frontend');
const textAsset = /\.(?:html|js|css|json)$/i;

async function readTextAssets(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...await readTextAssets(target));
    else if (entry.isFile() && textAsset.test(entry.name)) {
      result.push({ path: target, content: await readFile(target, 'utf8') });
    }
  }
  return result;
}

/**
 * Checks build isolation only. The backend operator guard and hosted identity
 * checks are separate release gates; this is not an authorization test.
 */
export async function verifyStaffArtifactBoundary({
  customerDir = path.join(frontendRoot, 'dist'),
  staffDir = path.join(frontendRoot, 'dist-staff'),
} = {}) {
  const [customerIndex, staffIndex, customerAssets, staffAssets] = await Promise.all([
    readFile(path.join(customerDir, 'index.html'), 'utf8'),
    readFile(path.join(staffDir, 'index.html'), 'utf8'),
    readTextAssets(customerDir),
    readTextAssets(staffDir),
  ]);
  if (!customerIndex.includes('<title>TryTrovan')) {
    throw new Error('customer artifact is not the expected TryTrovan build');
  }
  if (!staffIndex.includes('<title>Trovan Company Operations')) {
    throw new Error('staff artifact is not the expected separate staff build');
  }
  if (!/<meta\s+name="robots"\s+content="noindex, nofollow"/i.test(staffIndex)) {
    throw new Error('staff artifact must be noindex');
  }

  const customerContent = customerAssets.map((asset) => asset.content).join('\n');
  const staffContent = staffAssets.map((asset) => asset.content).join('\n');
  if (['Website requests', 'Website receipt ID', '/api/marketing-leads/website/', '/api/staff/organizations', 'Trovan Company Operations']
    .some((marker) => customerContent.includes(marker))) {
    throw new Error('customer artifact contains staff-only code');
  }
  if (!staffContent.includes('Website requests') ||
      !staffContent.includes('/api/staff/organizations')) {
    throw new Error('staff artifact is missing required operator code');
  }
  if (['DispatchBoardOpsPage', 'DriverWorkspacePage', 'RoutingWorkspacePage', 'JobsPageEnhancedV2']
    .some((marker) => staffContent.includes(marker))) {
    throw new Error('staff artifact contains customer workspace code');
  }
  if (['preview-auth-bypass', 'preview-data-mode'].some((marker) => staffContent.includes(marker))) {
    throw new Error('staff artifact contains preview-only code');
  }
  if (['TROVAN_WEBSITE_LEAD_BRIDGE_SECRET', 'X-Trovan-Bridge-Token', 'intake-bridge-stage.trytrovan.com']
    .some(marker => staffContent.includes(marker) || customerContent.includes(marker))) {
    throw new Error('browser artifacts contain private website lead bridge configuration');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    await verifyStaffArtifactBoundary();
    process.stdout.write('Separate staff/customer artifact boundary passed.\n');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
