import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { listCandidateFiles, verifyCandidateIntegrity } from './release-candidate-integrity.mjs';

const directoryFlag = process.argv.indexOf('--directory');
const expectedFlag = process.argv.indexOf('--expected-content-sha256');
const verifyIntegrity = process.argv.includes('--verify-integrity') || expectedFlag >= 0;
const directoryArg = directoryFlag >= 0 ? process.argv[directoryFlag + 1] : null;
const expectedDigest = expectedFlag >= 0 ? process.argv[expectedFlag + 1] : undefined;
if ((directoryFlag >= 0 && (!directoryArg || directoryArg.startsWith('--')))
    || (verifyIntegrity && !directoryArg) || (expectedFlag >= 0 && !expectedDigest)) {
  console.error('Usage: release-candidate-check.mjs --directory <path> [--verify-integrity] [--expected-content-sha256 <digest>]');
  process.exit(1);
}
const candidateDirectory = directoryArg ? resolve(directoryArg) : null;

const suppliedBase = process.argv[2]?.trim();
const zeroSha = /^0{40}$/;
const base =
  suppliedBase && !zeroSha.test(suppliedBase)
    ? suppliedBase
    : 'HEAD^';
const browserOutputPath = /(^|\/)(?:test-results|playwright-report)\//;

let changedFiles;
try {
  if (candidateDirectory) {
    changedFiles = listCandidateFiles(candidateDirectory);
  } else {
  changedFiles = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=ACMRTUXB', `${base}...HEAD`],
    { encoding: 'utf8' },
  )
    .split('\n')
    .map((file) => file.trim())
    .filter(Boolean);
  const worktreeFiles = execFileSync(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { encoding: 'utf8' },
  )
    .split('\n')
    .filter((line) => !line.slice(0, 2).includes('D'))
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .flatMap((file) => file.split(' -> '));
  // Unchanged browser output inherited from the baseline is still present in
  // the release checkout. Inspect the full index for these generated files.
  const trackedBrowserOutput = execFileSync(
    'git',
    ['ls-files', '--cached', '-z'],
    { encoding: 'utf8' },
  ).split('\0').filter((file) => browserOutputPath.test(file));
  changedFiles = [...new Set([...changedFiles, ...worktreeFiles, ...trackedBrowserOutput])];
  }
} catch (error) {
  console.error(`Unable to compare release scope against ${base}.`);
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const generatedPatterns = [
  /^\.artifacts\//,
  /^\.codex\/launch-audit\//,
  /(^|\/)\.tmp\//,
  /^audit\//,
  /^codex-qa-artifacts\//,
  /^docs\/(audits|mockups|[^/]*concepts[^/]*|superpowers)\//,
  // This operator runbook is release source, not generated review evidence.
  /^docs\/(?!launch\/pilot-planner-preview\.md$).*(?:audit|review|GPT6_|VALIDATION_REPORT)/i,
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /(^|\/)coverage\//,
  /(^|\/)\.env(?:\.(?!example$).+)?$/i,
  /(^|\/)\.git(?:\/|$)/,
  /\.(?:pem|key|p12|pfx)$/i,
  browserOutputPath,
  /(^|\/)\.DS_Store$/,
  /^(PRODUCT_UI_.*|SECURITY_HARDENING_REPORT|STEP_\d+_.*|TROVAN_MIGRATION_QA_RESULTS)\.md$/,
];

const forbidden = changedFiles.filter((file) =>
  generatedPatterns.some((pattern) => pattern.test(file)),
);

if (forbidden.length) {
  console.error('Release candidate contains generated audit or QA artifacts:');
  forbidden.forEach((file) => console.error(`- ${file}`));
  process.exit(1);
}

if (verifyIntegrity) {
  try {
    console.log('Release content verified: ' + verifyCandidateIntegrity(candidateDirectory, expectedDigest));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

console.log(
  `Release scope is clean: ${changedFiles.length} path(s), no generated audit or QA artifacts.`,
);
