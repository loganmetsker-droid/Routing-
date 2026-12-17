import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { assertCandidatePath, manifestName, readReleaseFile, releaseContentDigest } from './release-candidate-integrity.mjs';

const root = process.cwd();
const destinationArg =
  process.argv[2] ||
  `.tmp/release-candidate-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}`;
const destination = resolve(root, destinationArg);
if (existsSync(destination)) {
  throw new Error(`Release candidate directory already exists: ${destination}`);
}
if (!destination.startsWith(`${resolve(root, '.tmp')}${sep}`)) {
  throw new Error('Release candidates must be created under .tmp/.');
}

const allowedPrefixes = [
  '.github/',
  'backend/',
  'docs/',
  'e2e/',
  'frontend/',
  'infrastructure/',
  'ios/',
  'routing-service/',
  'scripts/',
  'shared/',
];
const allowedRootFiles = new Set([
  '.env.example',
  '.gitignore',
  '.dockerignore',
  '.gitattributes',
  'README.md',
  'CLAUDE.md',
  'TESTING_GUIDE.md',
  'TROUBLESHOOTING.md',
  'SETUP_DATABASE.md',
  'OSRM_SETUP.md',
  'docker-compose.yml',
  'package-lock.json',
  'package.json',
  'playwright.config.ts',
  'render.yaml',
  'wrangler.toml',
  'wrangler.customer.toml',
  'wrangler.staff.toml',
  'wrangler.website-lead-bridge.staging.toml',
]);
const allowedLeadWorkerSource = /^workers\/(?:customer\.mjs|site\.mjs|website-lead-(?:readback|bridge)\.mjs|migrations\/\d{4}_[a-z0-9_]+\.sql|migration-drafts\/0002_website_lead_close_audit\.sql\.draft)$/;
const deniedPatterns = [
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /(^|\/)coverage\//,
  /(^|\/)playwright-report\//,
  /(^|\/)test-results\//,
  /(^|\/)__pycache__\//,
  /(^|\/)\.pytest_cache\//,
  /(^|\/)\.ruff_cache\//,
  /(^|\/)\.DS_Store$/,
  /(^|\/)\.git(?:\/|$)/,
  /(^|\/)\.env\.(local|production)$/,
  /^(audit|codex-qa-artifacts|\.artifacts|\.codex)\//,
  /(^|\/)\.tmp\//,
  /^docs\/(audits|mockups|[^/]*concepts[^/]*|superpowers)\//,
  // Keep the same exact runbook exception as the release scope check.
  /^docs\/(?!launch\/pilot-planner-preview\.md$).*(?:audit|review|GPT6_|VALIDATION_REPORT)/i,
  /(^|\/)\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /(^|\/)(PRODUCT_UI_.*|SECURITY_HARDENING_REPORT|STEP_\d+_.*|TROVAN_MIGRATION_QA_RESULTS)\.md$/,
];

const canonicalRoot = realpathSync(root);
function isWithin(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function isSafeSourceFile(file) {
  assertCandidatePath(file);
  const source = resolve(root, file);
  if (!isWithin(root, source)) {
    throw new Error(`Release source escapes repository: ${file}`);
  }
  let current = root;
  let sourceStat;
  for (const segment of file.split('/')) {
    current = resolve(current, segment);
    try {
      sourceStat = lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return false; // Tracked file deleted in the worktree.
      throw error;
    }
    if (sourceStat.isSymbolicLink()) {
      throw new Error(`Release source contains a symbolic link: ${file}`);
    }
  }
  if (!sourceStat.isFile() || !isWithin(canonicalRoot, realpathSync(source))) {
    return false;
  }
  return true;
}

function selectFiles() {
  const listed = execFileSync(
    'git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root },
  ).toString('utf8').split('\0').filter(Boolean);
  return [...new Set(listed)].filter((file) => {
    const allowed = allowedRootFiles.has(file) || allowedLeadWorkerSource.test(file)
      || allowedPrefixes.some((prefix) => file.startsWith(prefix));
    const template = /(^|\/)\.env\.example$/.test(file);
    return allowed && (template || !deniedPatterns.some((pattern) => pattern.test(file)));
  }).filter(isSafeSourceFile).sort();
}

function ensurePhysicalDestinationParent() {
  const scratch = resolve(root, '.tmp');
  let current = root;
  for (const segment of relative(root, dirname(destination)).split(sep)) {
    current = resolve(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Release destination parent must be a physical directory, not a symbolic link.');
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' || current !== scratch) throw error;
      mkdirSync(current, { mode: 0o700 });
    }
  }
}

const getHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString('utf8').trim();
const sourceHead = getHead();
const included = selectFiles();
ensurePhysicalDestinationParent();
mkdirSync(destination, { mode: 0o700 });
const manifestFiles = included.map((file) => {
  if (!isSafeSourceFile(file)) throw new Error('Release source disappeared: ' + file);
  const { data, entry } = readReleaseFile(root, file);
  const target = resolve(destination, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data, { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 });
  return readReleaseFile(destination, file).entry;
});

if (getHead() !== sourceHead || JSON.stringify(selectFiles()) !== JSON.stringify(included)
    || manifestFiles.some((entry) => !isSafeSourceFile(entry.path)
      || JSON.stringify(readReleaseFile(root, entry.path).entry) !== JSON.stringify(entry))) {
  throw new Error('Release source changed during export; no manifest was written.');
}

const manifest = {
  schemaVersion: 2,
  createdAt: new Date().toISOString(),
  sourceHead,
  fileCount: manifestFiles.length,
  contentSha256: releaseContentDigest(manifestFiles),
  files: manifestFiles,
};
writeFileSync(
  resolve(destination, manifestName),
  `${JSON.stringify(manifest, null, 2)}\n`,
  { flag: 'wx' },
);
console.log(JSON.stringify({
  ok: true, destination, fileCount: manifest.fileCount, contentSha256: manifest.contentSha256,
}, null, 2));
