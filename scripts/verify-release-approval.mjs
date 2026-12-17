import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const isId = value => Number.isSafeInteger(value) && value > 0;
const isTarget = (name, target) => typeof name === 'string' && name.toLowerCase() === target;

export async function verifyReleaseApproval({ repository, runId, attempt, ref, target, getJson }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository || '') ||
      typeof runId !== 'string' || !/^[1-9][0-9]*$/.test(runId) || !isId(Number(runId)) ||
      !['staging', 'production'].includes(target)) {
    throw new Error('Invalid release approval context');
  }
  // GitHub review history is scoped to the run, not an individual attempt.
  // A fresh dispatch is required to get a new environment approval.
  if (ref !== 'refs/heads/main' || attempt !== '1') {
    throw new Error('Start a fresh promotion workflow dispatch from main; do not rerun it');
  }

  const base = `repos/${repository}`;
  const environmentPath = `${base}/environments/${target}`;
  const environment = await getJson(environmentPath);
  if (!isId(environment?.id) || !isTarget(environment.name, target)) {
    throw new Error('GitHub did not return the intended release environment');
  }
  const rules = Array.isArray(environment.protection_rules)
    ? environment.protection_rules.filter(rule => rule?.type === 'required_reviewers') : [];
  const approvedReviewers = new Set((rules.length === 1 && Array.isArray(rules[0].reviewers)
    ? rules[0].reviewers : []).filter(entry => entry?.type === 'User' && isId(entry.reviewer?.id))
    .map(entry => entry.reviewer.id));
  if (!approvedReviewers.size) {
    throw new Error('The target GitHub environment needs an individually configured required reviewer');
  }
  if (environment.deployment_branch_policy?.custom_branch_policies !== true ||
      environment.deployment_branch_policy?.protected_branches !== false) {
    throw new Error('Restrict the target GitHub environment to the exact main branch');
  }
  const policy = await getJson(`${environmentPath}/deployment-branch-policies?per_page=100`);
  const branches = policy?.branch_policies;
  if (policy?.total_count !== 1 || !Array.isArray(branches) || branches.length !== 1 ||
      branches[0]?.name !== 'main' || ![undefined, 'branch'].includes(branches[0]?.type)) {
    throw new Error('Only an exact main branch policy may deploy to this GitHub environment');
  }

  const reviews = await getJson(`${base}/actions/runs/${runId}/approvals`);
  if (!Array.isArray(reviews)) throw new Error('GitHub did not return workflow review history');
  const matching = reviews.filter(review => Array.isArray(review?.environments) &&
    review.environments.some(entry => entry?.id === environment.id && isTarget(entry.name, target)));
  if (matching.some(review => review.state === 'rejected') ||
      !matching.some(review => review.state === 'approved' &&
        review.user?.type === 'User' && approvedReviewers.has(review.user.id))) {
    throw new Error('This run has no matching approval from a configured reviewer for the target environment');
  }
  return { target, runId };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const env = process.env;
  try {
    if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required for release approval verification');
    const result = await verifyReleaseApproval({
      repository: env.GITHUB_REPOSITORY,
      runId: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      ref: env.GITHUB_REF,
      target: env.RELEASE_TARGET,
      getJson: async path => {
        const response = await fetch(`https://api.github.com/${path}`, {
          headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GITHUB_TOKEN}` },
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (!response.ok) throw new Error(`GitHub release approval lookup failed with HTTP ${response.status}`);
        try {
          return await response.json();
        } catch {
          throw new Error('GitHub returned invalid approval data');
        }
      },
    });
    console.log(`Release environment approval verified for ${result.target} (workflow run ${result.runId})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Release environment approval unavailable');
    process.exitCode = 1;
  }
}
