import assert from 'node:assert/strict';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';

// No arguments, external databases, credentials or provider clients. The stack owns
// its isolated PostgreSQL/Redis processes and migrates only its newly created DB.
assert.equal(process.argv.length, 2, 'External targets are not accepted');
await withFirstFleetLocalStack(async stack => {
  for (const spec of ['jobs.http-tenant', 'jobs.processor','cargo-confirmation-migration']) {
    const result = stack.runLocalPostgresSuite('src/modules/jobs/' + spec + '.postgres.spec.ts');
    const counts = result.replace(/\u001b\[[0-9;]*m/g,'').split('\n').find(l => /^\s*Tests\s+\d+ passed/.test(l));
    assert.ok(counts, 'Missing PostgreSQL test summary for ' + spec);
    console.log(spec + ': ' + counts.trim());
  }
});
