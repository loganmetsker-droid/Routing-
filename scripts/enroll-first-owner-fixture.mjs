import assert from 'node:assert/strict';
import { parseFirstOwnerArguments, requireFirstOwnerFixture } from './first-owner-fixture.mjs';

// Fail before looking at Docker, configuration, network or a database.
requireFirstOwnerFixture();
const options = parseFirstOwnerArguments(process.argv.slice(2));
const { withFirstOwnerDatabase } = await import('./first-fleet-local-stack.mjs');
await withFirstOwnerDatabase(async ({ enrollSyntheticFirstOwner }) => {
  const result = await enrollSyntheticFirstOwner(options);
  if (options.approve) {
    // Verify the durable receipt on another connection before reporting success.
    const readback = await enrollSyntheticFirstOwner();
    assert.equal(readback.status, 'already-applied');
    assert.equal(readback.receipt, result.receipt);
    assert.equal(readback.membershipId, result.membershipId);
  }
  console.log(JSON.stringify(result, null, 2));
});
