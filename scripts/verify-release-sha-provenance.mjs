import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const requiredJob = 'Build, Test, Security, And E2E';
const driverGate = 'Run isolated driver browser gate';
const fullBrowserGate = 'Run full Playwright suite';
const requiredSteps = [
  'Exclude generated audit and QA artifacts', 'Require zero high or critical advisories',
  'Check patch whitespace', 'Build workspace', 'Verify raw website and login metadata',
  'Build the Render backend image from monorepo root', 'Check the packaged backend runtime',
  'Build separate staff portal and verify artifact isolation', 'Verify Cloudflare static asset limits',
  'Lint frontend', 'Test backend', 'Test frontend', 'Test release and smoke contracts',
  'Verify migrations from an empty database', 'Verify isolated real persistence and tenant boundary',
  'Test routing service', 'Verify workflows in the separate staff build',
  'Verify scoped staff support against a loopback fixture',
  'Verify public lead intake in the production build', driverGate, fullBrowserGate,
];

export async function verifyReleaseShaProvenance({ releaseSha, repository, getJson, git }) {
  if (!shaPattern.test(releaseSha || '')) throw new Error('Release SHA must be a full lowercase commit ID');
  if (!repositoryPattern.test(repository || '')) throw new Error('Invalid GitHub repository');

  const base = `repos/${repository}`;
  const branch = await getJson(`${base}/branches/main`);
  const mainHead = branch?.commit?.sha;
  if (branch?.name !== 'main' || branch.protected !== true || !shaPattern.test(mainHead || '')) {
    throw new Error('Release requires a protected main branch with a valid head commit');
  }
  if (git(['rev-parse', 'HEAD']) !== mainHead) {
    throw new Error('Trusted checkout no longer matches the protected main branch');
  }
  try {
    git(['merge-base', '--is-ancestor', releaseSha, mainHead]);
  } catch {
    throw new Error('Release SHA must be an ancestor of protected main');
  }

  const runs = await getJson(`${base}/actions/workflows/ci-cd.yml/runs?branch=main&event=push&head_sha=${releaseSha}&status=success&per_page=100`);
  const run = runs?.workflow_runs?.find((candidate) =>
    Number.isSafeInteger(candidate?.id) && candidate.id > 0 &&
    Number.isSafeInteger(candidate.run_attempt) && candidate.run_attempt > 0 &&
    candidate.head_sha === releaseSha && candidate.head_branch === 'main' &&
    candidate.event === 'push' && candidate.status === 'completed' &&
    candidate.conclusion === 'success');
  if (!run) throw new Error('Release SHA has no successful push release gate on main');

  const jobs = await getJson(`${base}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length) {
    throw new Error('GitHub returned incomplete job evidence for the CI attempt');
  }
  const releaseJobs = jobs.jobs.filter((job) => job?.name === requiredJob);
  const job = releaseJobs[0];
  if (releaseJobs.length !== 1 || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
      job.head_sha !== releaseSha || job.status !== 'completed' || job.conclusion !== 'success') {
    throw new Error('Release SHA has no successful release-gate job for the exact commit and CI attempt');
  }

  const stepNumbers = new Map();
  for (const name of requiredSteps) {
    const candidates = Array.isArray(job.steps) ? job.steps.filter(step => step?.name === name) : [];
    const step = candidates[0];
    if (candidates.length !== 1 || step.status !== 'completed' || step.conclusion !== 'success' ||
        !Number.isSafeInteger(step.number) || step.number < 1) {
      throw new Error(`Missing successful required release CI step: ${name}`);
    }
    stepNumbers.set(name, step.number);
  }
  if (stepNumbers.get(driverGate) >= stepNumbers.get(fullBrowserGate)) {
    throw new Error('The isolated driver browser gate must precede the full Playwright suite');
  }
  if (new Set(stepNumbers.values()).size !== requiredSteps.length) {
    throw new Error('GitHub returned duplicate numbers for required release CI steps');
  }
  return { releaseSha, mainHead, runId: run.id, runAttempt: run.run_attempt };
}

async function githubJson(path, token) {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub provenance API failed with HTTP ${response.status}`);
  return response.json();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error('GITHUB_TOKEN is required for release provenance');
    process.exitCode = 1;
  } else {
    verifyReleaseShaProvenance({
      releaseSha: process.env.RELEASE_SHA,
      repository: process.env.GITHUB_REPOSITORY,
      getJson: (path) => githubJson(path, token),
      git: (args) => execFileSync('git', args, { encoding: 'utf8' }).trim(),
    }).then(({ releaseSha, runId, runAttempt }) => {
      console.log(`Release provenance passed for ${releaseSha} (CI run ${runId}, attempt ${runAttempt})`);
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : 'Release provenance unavailable');
      process.exitCode = 1;
    });
  }
}
