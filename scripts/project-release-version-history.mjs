import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const versionId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const deployId = /^dep-[a-z0-9]+$/;
const commitId = /^[a-f0-9]{40}$/;
const isoDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const renderStatuses = new Set([
  'created', 'queued', 'build_in_progress', 'update_in_progress', 'live', 'deactivated',
  'build_failed', 'update_failed', 'canceled', 'pre_deploy_in_progress', 'pre_deploy_failed',
]);

export function projectReleaseVersionHistory(provider, rows) {
  if (!Array.isArray(rows) || rows.length > 100) throw new Error('Invalid deployment history list');
  if (provider === 'cloudflare') return rows.map((row) => {
    if (typeof row?.id !== 'string' || !versionId.test(row.id) ||
        typeof row.created_on !== 'string' || !isoDate.test(row.created_on) ||
        !Array.isArray(row.versions) || row.versions.length === 0) {
      throw new Error('Invalid Cloudflare deployment metadata');
    }
    return {
      id: row.id,
      created_on: row.created_on,
      versions: row.versions.map((version) => {
        if (typeof version?.version_id !== 'string' || !versionId.test(version.version_id) ||
            !Number.isFinite(version.percentage) || version.percentage < 0 || version.percentage > 100) {
          throw new Error('Invalid Cloudflare version metadata');
        }
        return { version_id: version.version_id, percentage: version.percentage };
      }),
    };
  });
  if (provider === 'render') return rows.map(({ deploy } = {}) => {
    const sha = deploy?.commit?.id ?? null;
    if (typeof deploy?.id !== 'string' || !deployId.test(deploy.id) ||
        !renderStatuses.has(deploy.status) ||
        typeof deploy.createdAt !== 'string' || !isoDate.test(deploy.createdAt) ||
        (sha !== null && (typeof sha !== 'string' || !commitId.test(sha)))) {
      throw new Error('Invalid Render deployment metadata');
    }
    return { id: deploy.id, status: deploy.status, createdAt: deploy.createdAt, commitSha: sha };
  });
  throw new Error('Unknown release version provider');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const projected = projectReleaseVersionHistory(process.argv[2], JSON.parse(readFileSync(0, 'utf8')));
    console.log(JSON.stringify(projected, null, 2));
  } catch {
    // Never echo the provider body, including malformed JSON snippets.
    console.error('Unable to retain deployment history: invalid provider metadata.');
    process.exitCode = 1;
  }
}
