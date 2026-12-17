import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const environment = 'trovan-staging-verified';
const task = 'trovan:verified-release';
const shaPattern = /^[a-f0-9]{40}$/;
const repositoryPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const isId = value => Number.isSafeInteger(value) && value > 0;
const succeeded = value => value?.status === 'completed' && value.conclusion === 'success';
const requiredSteps = [
  'Require reviewed SHA and successful release CI',
  'Verify protected environment approval',
  'Checkout exact release SHA',
  'Confirm checked-out SHA',
  'Wait for immutable release health',
  'Prove exact SHA on every deployed surface',
  'Prove deployed HTML and frontend assets match the exact build',
  'Verify the isolated callback boundary before provider smoke',
  'Run strict staging smoke',
  'Create redacted staging smoke receipt',
  'Run authenticated hosted Playwright gate',
  'Run hosted staff WorkOS gate',
  'Upload release evidence',
  'Reconfirm staging identity after hosted tests',
  'Record verified staging SHA',
];

export async function verifyStagingAttestation({ releaseSha, repository, getJson, isAncestor }) {
  if (!repositoryPattern.test(repository || '') || !shaPattern.test(releaseSha || '')) {
    throw new Error('Invalid GitHub staging attestation context');
  }
  const base = `repos/${repository}`;
  const deployments = await getJson(`${base}/deployments?environment=${environment}&task=${encodeURIComponent(task)}&sha=${releaseSha}&per_page=1`);
  const record = deployments?.[0];
  if (!Array.isArray(deployments) || deployments.length !== 1 || !isId(record?.id) ||
      record.environment !== environment || record.task !== task || record.sha !== releaseSha) {
    throw new Error('No verified staging record for the exact release SHA');
  }
  let payload;
  try {
    payload = typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload;
  } catch { /* Reject malformed metadata without logging it. */ }
  const { version, runId, runAttempt, artifactId, mode } = payload ?? {};
  if (version !== 1 || !isId(runId) || runAttempt !== 1 || !isId(artifactId) ||
      !['deploy-and-verify', 'verify-running'].includes(mode)) {
    throw new Error('Staging record is missing an eligible workflow attempt or evidence artifact');
  }
  const runUrl = `https://github.com/${repository}/actions/runs/${runId}/attempts/${runAttempt}`;
  const statuses = await getJson(`${base}/deployments/${record.id}/statuses?per_page=1`);
  if (!Array.isArray(statuses) || statuses.length !== 1 || statuses[0]?.state !== 'success' ||
      statuses[0]?.environment !== environment || statuses[0]?.log_url !== runUrl) {
    throw new Error('The current staging record is not successful for the referenced workflow attempt');
  }

  const attemptPath = `${base}/actions/runs/${runId}/attempts/${runAttempt}`;
  const run = await getJson(attemptPath);
  const repositoryId = run?.repository?.id;
  if (run?.id !== runId || run?.run_attempt !== runAttempt || !succeeded(run) ||
      !['.github/workflows/release.yml', '.github/workflows/release.yml@main'].includes(run.path) ||
      run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
      typeof run.repository?.full_name !== 'string' || run.repository.full_name.toLowerCase() !== repository.toLowerCase() ||
      !isId(repositoryId) || run.head_repository?.id !== repositoryId ||
      !shaPattern.test(run.head_sha || '') || !isAncestor(run.head_sha)) {
    throw new Error('Staging proof is not a successful dispatch of the trusted main release workflow');
  }

  const jobs = await getJson(`${attemptPath}/jobs?per_page=100`);
  const job = jobs?.jobs?.[0];
  if (!Array.isArray(jobs?.jobs) || jobs.total_count !== 1 || jobs.jobs.length !== 1 ||
      job?.name !== 'Promote Immutable SHA' || job.run_id !== runId ||
      (job.run_attempt !== undefined && job.run_attempt !== runAttempt) ||
      job.head_sha !== run.head_sha || !succeeded(job) || !Array.isArray(job.steps)) {
    throw new Error('GitHub did not return the successful job for the exact staging attempt');
  }
  let prior = 0;
  for (const name of requiredSteps) {
    const steps = job.steps.filter(step => step?.name === name);
    const step = steps[0];
    if (steps.length !== 1 || !succeeded(step) || !isId(step.number) || step.number <= prior) {
      throw new Error(`Missing successful, ordered staging step: ${name}`);
    }
    prior = step.number;
  }
  // Both modes must prove the same running release, but only deploy-and-verify deploys it.
  const renders = job.steps.filter(step => step?.name === 'Deploy Render services at exact SHA');
  if (renders.length !== 1 || renders[0].status !== 'completed' ||
      renders[0].conclusion !== (mode === 'verify-running' ? 'skipped' : 'success')) {
    throw new Error('Staging action does not match the recorded verification mode');
  }

  const artifact = await getJson(`${base}/actions/artifacts/${artifactId}`);
  if (artifact?.id !== artifactId || artifact.expired !== false || !isId(artifact.size_in_bytes) ||
      artifact.name !== `staging-release-${mode}-${releaseSha}-attempt-${runAttempt}` ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest || '') ||
      artifact.workflow_run?.id !== runId || artifact.workflow_run.repository_id !== repositoryId ||
      artifact.workflow_run.head_repository_id !== repositoryId ||
      artifact.workflow_run.head_branch !== 'main' || artifact.workflow_run.head_sha !== run.head_sha) {
    throw new Error('Retained staging evidence is missing, expired, or belongs to another release or run');
  }
  return { runUrl, artifactId };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const env = process.env;
  try {
    if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required for staging attestation');
    const { runUrl } = await verifyStagingAttestation({
      repository: env.GITHUB_REPOSITORY,
      releaseSha: env.RELEASE_SHA,
      isAncestor: sha => spawnSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { stdio: 'ignore' }).status === 0,
      getJson: async path => {
        try {
          const response = await fetch(`https://api.github.com/${path}`, {
            headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GITHUB_TOKEN}` },
            redirect: 'error', signal: AbortSignal.timeout(10_000),
          });
          if (response.ok) return await response.json();
        } catch { /* Do not log GitHub response bodies or transport data. */ }
        throw new Error('GitHub could not supply staging attestation evidence');
      },
    });
    console.log(runUrl);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Staging attestation unavailable');
    process.exitCode = 1;
  }
}
