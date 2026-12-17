import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';
import { verifyStagingAttestation } from './verify-staging-attestation.mjs';

const repository = 'example/routing';
const releaseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const base = `repos/${repository}`;
const runUrl = `https://github.com/${repository}/actions/runs/42/attempts/1`;
const environment = 'trovan-staging-verified';
const workflow = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const releaseSteps = workflow.jobs.promote.steps;
const recordStep = releaseSteps.find(step => step.name === 'Record verified staging SHA');

function fixture(mode = 'verify-running') {
  const deployment = { id: 19, environment, task: 'trovan:verified-release', sha: releaseSha,
    payload: { version: 1, runId: 42, runAttempt: 1, artifactId: 23, mode } };
  const status = { state: 'success', environment, log_url: runUrl };
  const run = { id: 42, run_attempt: 1, status: 'completed', conclusion: 'success',
    event: 'workflow_dispatch', path: '.github/workflows/release.yml@main',
    head_branch: 'main', head_sha: headSha,
    repository: { id: 7, full_name: repository }, head_repository: { id: 7 } };
  const jobs = { total_count: 1, jobs: [{
    name: 'Promote Immutable SHA', run_id: 42, head_sha: headSha, status: 'completed', conclusion: 'success',
    steps: releaseSteps.filter(step => !!step.name).map(({ name }, index) => ({
      name, number: index + 1, status: 'completed',
      conclusion: name === 'Deploy Render services at exact SHA' && mode === 'verify-running' ? 'skipped' : 'success',
    })),
  }] };
  const artifact = { id: 23, name: `staging-release-${mode}-${releaseSha}-attempt-1`,
    size_in_bytes: 723, expired: false, digest: 'sha256:' + 'c'.repeat(64),
    workflow_run: { id: 42, repository_id: 7, head_repository_id: 7, head_branch: 'main', head_sha: headSha } };
  const responses = new Map([
    [`${base}/deployments?environment=${environment}&task=trovan%3Averified-release&sha=${releaseSha}&per_page=1`, [deployment]],
    [`${base}/deployments/19/statuses?per_page=1`, [status]],
    [`${base}/actions/runs/42/attempts/1`, run],
    [`${base}/actions/runs/42/attempts/1/jobs?per_page=100`, jobs],
    [`${base}/actions/artifacts/23`, artifact],
  ]);
  return { deployment, status, run, jobs, artifact, responses, context: {
    repository, releaseSha, isAncestor: sha => sha === headSha,
    getJson: async path => {
      assert.ok(responses.has(path), 'unexpected GitHub look-up');
      return responses.get(path);
    },
  } };
}

test('accepts only the ordered, successful staging attempt and retained exact-SHA artifact', async () => {
  for (const mode of ['deploy-and-verify', 'verify-running']) {
    const f = fixture(mode);
    if (mode === 'deploy-and-verify') f.deployment.payload = JSON.stringify(f.deployment.payload);
    const seen = [];
    const getJson = async path => { seen.push(path); return f.context.getJson(path); };
    assert.deepEqual(await verifyStagingAttestation({ ...f.context, getJson }), { runUrl, artifactId: 23 });
    assert.deepEqual(seen, [...f.responses.keys()]);
  }
});

test('rejects old, incomplete, revoked and misbound staging deployment records', async () => {
  for (const change of [
    ({ deployment }) => { delete deployment.payload; },
    ({ deployment }) => { deployment.payload = '{'; },
    ({ deployment }) => { deployment.payload.runAttempt = 2; },
    ({ deployment }) => { deployment.payload.mode = 'activate'; },
    ({ deployment }) => { deployment.sha = headSha; },
    ({ status }) => { status.state = 'inactive'; },
    ({ status }) => { status.log_url = runUrl.replace('/42/', '/43/'); },
    ({ status }) => { status.environment = 'staging'; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyStagingAttestation(f.context), /staging record/i);
  }
});

test('rejects failed, wrong-workflow, fork, or non-ancestor runs and incomplete job results', async () => {
  for (const change of [
    ({ run }) => { run.path = '.github/workflows/website.yml@main'; },
    ({ run }) => { run.run_attempt = 2; },
    ({ run }) => { run.conclusion = 'failure'; },
    ({ run }) => { run.head_repository.id = 30; },
    ({ context }) => { context.isAncestor = () => false; },
    ({ jobs }) => { jobs.total_count = 2; },
    ({ jobs }) => { jobs.jobs[0].run_attempt = 2; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyStagingAttestation(f.context), /trusted main release workflow|exact staging attempt/);
  }
});

test('rejects skipped WorkOS, forged sequencing, and mode that does not match deployed actions', async () => {
  for (const name of ['Run authenticated hosted Playwright gate', 'Run hosted staff WorkOS gate',
    'Reconfirm staging identity after hosted tests', 'Upload release evidence']) {
    const f = fixture();
    f.jobs.jobs[0].steps.find(step => step.name === name).conclusion = 'skipped';
    await assert.rejects(verifyStagingAttestation(f.context), /Missing successful, ordered staging step/);
  }
  const reordered = fixture();
  reordered.jobs.jobs[0].steps.find(step => step.name === 'Record verified staging SHA').number = 1;
  await assert.rejects(verifyStagingAttestation(reordered.context), /ordered staging step/);
  const wrongMode = fixture();
  wrongMode.jobs.jobs[0].steps.find(step => step.name === 'Deploy Render services at exact SHA').conclusion = 'success';
  await assert.rejects(verifyStagingAttestation(wrongMode.context), /recorded verification mode/);
});

test('staging cannot be certified by a green smoke step without a retained receipt step', async () => {
  const f = fixture();
  const name = 'Create redacted staging smoke receipt';
  f.jobs.jobs[0].steps = f.jobs.jobs[0].steps.filter(step => step.name !== name);
  await assert.rejects(verifyStagingAttestation(f.context), /Missing successful, ordered staging step: Create redacted staging smoke receipt/);
});

test('does not accept artifact metadata from another attempt, run, commit or repository', async () => {
  for (const change of [
    artifact => { artifact.expired = true; },
    artifact => { artifact.name = artifact.name.replace('attempt-1', 'attempt-2'); },
    artifact => { artifact.name = artifact.name.replace(releaseSha, headSha); },
    artifact => { artifact.workflow_run.id += 1; },
    artifact => { artifact.workflow_run.head_sha = releaseSha; },
    artifact => { artifact.workflow_run.repository_id = 8; },
    artifact => { delete artifact.digest; },
  ]) {
    const f = fixture();
    change(f.artifact);
    await assert.rejects(verifyStagingAttestation(f.context), /Retained staging evidence/);
  }
});

test('actual staging writer records the attempt and artifact link, and withholds invalid writes', t => {
  for (const [attempt, mode, artifact] of [['1', 'verify-running', '23'], ['1', 'activate', '23'],
    ['2', 'verify-running', '23'], ['1', 'verify-running', '']]) {
    const directory = mkdtempSync(join(tmpdir(), 'trovan-attestation-writer-'));
    t.after(() => rmSync(directory, { force: true, recursive: true }));
    // Shell fixture captures only the two permitted GitHub commands; nothing is forwarded.
    const stub = `
      gh() {
        case "$*" in
          "api --method POST repos/example/routing/deployments --input - --jq .id")
            cat > deployment.json
            printf '19\\n' ;;
          "api --method POST repos/example/routing/deployments/19/statuses --input - --silent")
            cat > status.json ;;
          *) return 91 ;;
        esac
      }
    `;
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', stub + recordStep.run], { cwd: directory,
      encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: '42',
        GITHUB_RUN_ATTEMPT: attempt, RELEASE_SHA: releaseSha, EVIDENCE_ARTIFACT_ID: artifact, STAGING_MODE: mode } });
    assert.ifError(result.error);
    if (attempt === '1' && mode === 'verify-running' && artifact) {
      assert.equal(result.status, 0, result.stderr);
      const deployment = JSON.parse(readFileSync(join(directory, 'deployment.json')));
      assert.equal(deployment.ref, releaseSha);
      assert.deepEqual(deployment.payload, { version: 1, runId: 42, runAttempt: 1, artifactId: 23, mode });
      const status = JSON.parse(readFileSync(join(directory, 'status.json')));
      assert.equal(status.log_url, runUrl);
      assert.equal(status.state, 'success');
    } else {
      assert.equal(result.status, 1);
      assert.deepEqual(readdirSync(directory), []);
    }
  }
});
