import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const frontendRoot = path.resolve(path.dirname(scriptPath), '../frontend');
const fixtureMarkers = [
  'TROVAN_PROTECTED_REHEARSAL', 'TROVAN_REHEARSAL_BROWSER', 'rehearsal.staff_bound',
  'Simulated WorkOS code', 'Trovan Staff · Local rehearsal', 'trovan_local_',
  'workos.example.test', 'protected-rehearsal', 'synthetic-workos',
  'TROVAN_FIRST_OWNER_FIXTURE_ENABLED', 'enrollment.fixture_first_owner', 'fixture-enrollment-001',
  'trovan-synthetic-only', 'trovan-synthetic-enrollment-001', 'first-owner-fixture',
  'Staff workspace areas', 'Staff workspace · synthetic fixture', 'VITE_STAFF_WORKSPACE_FIXTURE',
  'Review jobs and correct an unstarted job label',
];
const serverOnlyMarkers = [
  'TROVAN_PROTECTED_OPERATIONS', 'TROVAN_OPERATIONS_REVIEW', 'TROVAN_PROTECTED_WORKOS_ENABLED',
  'TROVAN_FINANCE_BINDING_', 'protected.staff_bound', 'assisted_subscription_binding',
  'protected-operations', 'STAFF_WORKOS_API_KEY', 'TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS',
];
const supportMarkers = [
  'x-trovan-support-capability', '/api/staff/support-sessions', 'Support workspace views', 'support_session.start',
];
const bridgeMarkers = [
  'TROVAN_WEBSITE_LEAD_BRIDGE_SECRET', 'X-Trovan-Bridge-Token', 'intake-bridge-stage.trytrovan.com',
];

// Inspect unreferenced chunks and static downloads too. Keep only the marker
// results in memory, not a concatenated copy of the entire media bundle.
async function scanAssets(root, rules, required = new Set()) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error('browser artifact contains a symbolic link');
    if (!entry.isDirectory() && !entry.isFile()) throw new Error('unexpected browser artifact entry');
    if (/\.map$/i.test(entry.name)) throw new Error('browser artifact contains a source map');
    const content = entry.isFile() ? await readFile(target) : null;
    for (const [markers, message] of rules) {
      if (markers.some(marker => entry.name.includes(marker) || content?.includes(marker))) throw new Error(message);
    }
    if (entry.isDirectory()) await scanAssets(target, rules, required);
    else if (/\.(?:html|m?js)$/i.test(entry.name)) {
      for (const marker of required) if (content.includes(marker)) required.delete(marker);
    }
  }
}

/**
 * Checks build isolation only. The backend operator guard and hosted identity
 * checks are separate release gates; this is not an authorization test.
 */
export async function verifyStaffArtifactBoundary({
  customerDir = path.join(frontendRoot, 'dist'),
  staffDir = path.join(frontendRoot, 'dist-staff'),
  target = 'production',
} = {}) {
  if (!['production', 'staging'].includes(target)) throw new Error('invalid artifact target');
  const common = [
    [fixtureMarkers, 'browser artifact contains local fixture code'],
    [serverOnlyMarkers, 'browser artifact contains server-only protected operations code'],
    [bridgeMarkers, 'browser artifacts contain private website lead bridge configuration'],
  ];
  const required = new Set(['Website requests', '/api/staff/organizations']);
  const staffRules = [
    ...common,
    [['DispatchBoardOpsPage', 'DriverWorkspacePage', 'RoutingWorkspacePage', 'JobsPageEnhancedV2'],
      'staff artifact contains customer workspace code'],
    [['preview-auth-bypass', 'preview-data-mode'], 'staff artifact contains preview-only code'],
  ];
  if (target === 'production') staffRules.push([supportMarkers, 'production staff artifact contains support code']);
  await Promise.all([
    scanAssets(customerDir, [...common, [
      ['Website requests', 'Website receipt ID', '/api/marketing-leads/website/', '/api/staff/',
        'Trovan Company Operations', ...supportMarkers], 'customer artifact contains staff-only code',
    ]]),
    scanAssets(staffDir, staffRules, required),
  ]);
  const [customerIndex, staffIndex] = await Promise.all([
    readFile(path.join(customerDir, 'index.html'), 'utf8'),
    readFile(path.join(staffDir, 'index.html'), 'utf8'),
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

  if (required.size) {
    throw new Error('staff artifact is missing required operator code');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    await verifyStaffArtifactBoundary({ target: process.env.TROVAN_RELEASE_TARGET });
    process.stdout.write('Separate staff/customer artifact boundary passed.\n');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
