// No provider, network or credential reads. Only the explicitly selected H04
// staging job may generate this repository-readable, field-allowlisted artifact.
import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const names = Object.freeze([
  'authenticated-live-session', 'create-through-ui-and-api', 'update-through-ui-and-api',
  'driver-create-through-ui-and-api', 'vehicle-create-through-ui-and-api', 'job-create-through-ui-and-api',
  'browser-reload-all-core-entities', 'sign-out-clears-session', 'sign-out-sign-in-round-trip',
  'fresh-browser-context-and-api-read-all-core-entities',
]);
const reject = () => { throw Error('H04 receipt could not be verified; reconcile the protected synthetic fleet before retry'); };
export const retainedPath = 'release-evidence/h04/staging-h04.json';
export function h04Scope(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.TROVAN_RELEASE_TARGET !== 'staging' || env.TROVAN_H04_CI_RECEIPT !== 'true' ||
    typeof env.RELEASE_SHA !== 'string' || !/^[0-9a-f]{40}$/.test(env.RELEASE_SHA) ||
    ![env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT].every(v => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v))) reject();
  return { case: 'H04', environment: 'staging', releaseSha: env.RELEASE_SHA, workflowRunId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT };
}
export const correlation = scope => 'h04-' + scope.workflowRunId + '-' + scope.attempt;
export const vehicleRef = suffix => createHash('sha256').update(suffix).digest('hex').toUpperCase();
function safeReceipt(scope, status, checkpoints) {
  if (!['passed', 'incomplete'].includes(status) || !Array.isArray(checkpoints) || checkpoints.length > names.length ||
    checkpoints.some((name, index) => name !== names[index]) || (status === 'passed' && checkpoints.length !== names.length)) reject();
  return { schema: 1, case: 'H04', environment: 'staging', releaseSha: scope.releaseSha,
    workflowRunId: scope.workflowRunId, attempt: scope.attempt, status,
    // Never serialize fixture IDs, names, credentials, payloads, URLs or arbitrary error messages.
    verifiedCheckpoints: names.slice(0, checkpoints.length) };
}
function immutableWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
const intermediate = (dir, scope) => resolve(dir, '.tmp/launch-audit', correlation(scope) + '.receipt.json');
export function recordH04Result(env, status, checkpoints, dir = process.cwd()) {
  const scope = h04Scope(env);
  const safe = safeReceipt(scope, status, checkpoints.map(row => row?.status === 'passed' ? row.checkpoint : null));
  immutableWrite(intermediate(dir, scope), safe);
}
export function prepareH04Receipt(env, dir, markReady) {
  const scope = h04Scope(env);
  if (!['success','failure'].includes(env.H04_BROWSER_OUTCOME)) reject();
  let safe = safeReceipt(scope, 'incomplete', []);
  let verified = false, fd;
  try {
    fd = openSync(intermediate(dir, scope), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > 4096) reject();
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    if (data.schema !== 1 || Object.entries(scope).some(([key, value]) => data[key] !== value) ||
      Object.keys(data).length !== Object.keys(safe).length) reject();
    safe = safeReceipt(scope, data.status, data.verifiedCheckpoints);
    verified = safe.status === 'passed';
  } catch { /* Missing/invalid/unfinished never proves no writes. No raw exception or payload is retained. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  immutableWrite(resolve(dir, retainedPath), safe);
  markReady?.();
  if (env.H04_BROWSER_OUTCOME === 'success' && !verified) reject();
  return safe;
}
