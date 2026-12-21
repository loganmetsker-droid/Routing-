import assert from 'node:assert/strict';
import { requireFirstOwnerFixture } from './first-owner-fixture.mjs';

requireFirstOwnerFixture();
const { withFirstOwnerDatabase } = await import('./first-fleet-local-stack.mjs');
await withFirstOwnerDatabase(async ({ checkDb, enrollSyntheticFirstOwner: enroll }) => {
  const rowCounts = () => checkDb(`
    SELECT ARRAY[(SELECT count(*) FROM organizations), (SELECT count(*) FROM app_users),
      (SELECT count(*) FROM organization_memberships), (SELECT count(*) FROM audit_logs)];`);
  const before = rowCounts();
  const dry = await enroll();
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.plan.role, 'OWNER');
  assert.notEqual(dry.plan.operator, dry.plan.approvedBy);
  assert.match(dry.confirmation, /^[a-f0-9]{64}$/);
  assert.equal(dry.writes, 0);
  assert.equal(rowCounts(), before);
  await assert.rejects(enroll({ approve: '0'.repeat(64) }), /exact approved synthetic enrollment plan/);
  assert.equal(rowCounts(), before);
  console.log('PASS: dry-run and incorrect confirmation leave all four tables unchanged.');

  checkDb(`INSERT INTO app_users(email, display_name, auth_provider, external_id)
    VALUES ('first-owner-enrollment@trovan.example.test','Synthetic collision','workos','user_unrelated_fixture');`);
  let collisionCounts = rowCounts();
  await assert.rejects(enroll({ approve: dry.confirmation }), /conflicts.*No records were linked/);
  assert.equal(rowCounts(), collisionCounts);
  checkDb("UPDATE app_users SET email='collision-held@trovan.example.test' WHERE external_id='user_unrelated_fixture';");
  checkDb(`INSERT INTO organizations(name, slug, settings)
    VALUES ('Synthetic conflicting fleet','synthetic-conflict-held',
      '{"identity":{"workosOrganizationId":"org_trovan_fixture_001"}}');`);
  collisionCounts = rowCounts();
  await assert.rejects(enroll(), /conflicts.*No records were linked/);
  await assert.rejects(enroll({ approve: dry.confirmation }), /conflicts.*No records were linked/);
  assert.equal(rowCounts(), collisionCounts);
  checkDb(`UPDATE organizations SET settings='{"identity":{"workosOrganizationId":"org_unrelated_fixture"}}'
    WHERE slug='synthetic-conflict-held';`);
  console.log('PASS: matching email with a different immutable user ID and an existing organization binding both fail closed.');

  // An old invitation for the same email at a different fleet grants nothing.
  // It must neither authorize this request nor get consumed by its confirmation.
  checkDb(`INSERT INTO organization_invitations(organization_id,email,role,roles,status,provider,expires_at)
    SELECT id,'first-owner-enrollment@trovan.example.test','OWNER','["OWNER"]','EXPIRED','workos',now()-interval '1 day'
    FROM organizations WHERE slug='synthetic-conflict-held';`);
  const invitationState = () => checkDb(`SELECT i.status, i.accepted_at IS NULL, i.expires_at < now(),
    (SELECT count(*) FROM organization_memberships m WHERE m.organization_id=i.organization_id)
    FROM organization_invitations i JOIN organizations o ON o.id=i.organization_id
    WHERE o.slug='synthetic-conflict-held';`);
  assert.equal(invitationState(), 'EXPIRED|t|t|0');
  assert.deepEqual(await enroll(), dry);
  assert.equal(rowCounts(), collisionCounts);

  checkDb(`ALTER TABLE audit_logs ADD CONSTRAINT fixture_enrollment_audit_block
    CHECK (action <> 'enrollment.fixture_first_owner') NOT VALID;`);
  await assert.rejects(enroll({ approve: dry.confirmation }), /no success receipt/);
  assert.equal(rowCounts(), collisionCounts);
  checkDb('ALTER TABLE audit_logs DROP CONSTRAINT fixture_enrollment_audit_block;');
  console.log('PASS: an audit-write failure rolls back the fleet, principal and membership too.');

  checkDb(`CREATE FUNCTION fixture_skip_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER fixture_skip_audit BEFORE INSERT ON audit_logs
    FOR EACH ROW WHEN (NEW.action='enrollment.fixture_first_owner') EXECUTE FUNCTION fixture_skip_receipt();`);
  await assert.rejects(enroll({approve:dry.confirmation}), /no success receipt/,'silently omitted receipt was reported as success');
  assert.equal(rowCounts(),collisionCounts);
  checkDb('ALTER TABLE audit_logs DISABLE TRIGGER fixture_skip_audit;');
  console.log('PASS: suppressed receipt also rolls back all four records.');

  const a = { approve: dry.confirmation };
  const results = await Promise.all([enroll(a), enroll(a)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['already-applied', 'applied']);
  const [first, second] = results;
  assert.equal(first.receipt, second.receipt);
  assert.equal(first.membershipId, second.membershipId);
  const readback = JSON.parse(checkDb(`
    SELECT coalesce(json_agg(json_build_object('membership', m.id, 'role', m.role, 'roles', m.roles,
      'receipt', a.id, 'operator', a.actor_id, 'approver', a.new_value->>'approvedBy')), '[]')
    FROM audit_logs a JOIN organizations o ON o.id = a.organization_id
      JOIN organization_memberships m ON m.organization_id = o.id
      JOIN app_users u ON u.id = m.user_id
    WHERE a.entity_id = 'fixture-enrollment-001' AND a.action = 'enrollment.fixture_first_owner'
      AND o.slug = 'trovan-synthetic-enrollment-001'
      AND u.auth_provider = 'workos' AND u.external_id = 'user_trovan_fixture_001'
      AND o.settings->'identity'->>'workosOrganizationId' = 'org_trovan_fixture_001';`));
  assert.deepEqual(readback, [{ membership: first.membershipId, role: 'OWNER', roles: ['OWNER'],
    receipt: first.receipt, operator: dry.plan.operator, approver: dry.plan.approvedBy }]);
  assert.deepEqual(await enroll(), { status: 'already-applied', receipt: first.receipt, membershipId: first.membershipId });
  console.log('PASS: concurrent confirmations create one membership and one durable, exact audit receipt.');
  assert.equal(invitationState(), 'EXPIRED|t|t|0');
  console.log('PASS: the unrelated expired invitation remains unaccepted with no membership in that fleet.');

  // Discard both original replies from the caller's perspective. Only the reviewed
  // request is supplied to recovery, never the resulting receipt or membership ID.
  const committedCounts = rowCounts();
  const recovered = await enroll({ approve: dry.confirmation });
  assert.deepEqual(recovered, {
    status: 'already-applied', membershipId: readback[0].membership, receipt: readback[0].receipt,
  });
  assert.equal(rowCounts(), committedCounts);
  console.log('PASS: fresh confirmation recovers the committed receipt without a previous response or another write.');

  // Fault injection on this disposable synthetic receipt only. Preserve the
  // confirmation while changing one stored fact at a time.
  const receiptPredicate = "entity_id='fixture-enrollment-001' AND action='enrollment.fixture_first_owner'";
  for (const [column, mismatch, original] of [
    ['new_value', `new_value || '{"orderRef":"unrelated-fixture-order"}'::jsonb`, `new_value || '{"orderRef":"fixture-order-001"}'::jsonb`],
    ['new_value', `new_value || '{"role":"DRIVER"}'::jsonb`, `new_value || '{"role":"OWNER"}'::jsonb`],
    ['source', "'other_fixture'", "'synthetic_fixture'"],
    ['actor_type', "'other_operator'", "'fixture_operator'"],
    ['entity_type', "'other_fixture_event'", "'first_owner_enrollment'"],
  ]) {
    checkDb(`UPDATE audit_logs SET ${column}=${mismatch} WHERE ${receiptPredicate};`);
    await assert.rejects(enroll(), /no longer matches/);
    await assert.rejects(enroll(a), /no longer matches/);
    checkDb(`UPDATE audit_logs SET ${column}=${original} WHERE ${receiptPredicate};`);
    assert.equal((await enroll()).receipt, first.receipt);
  }
  console.log('PASS: wrong order, role, source, actor type or event type prevents receipt reuse in both modes.');

  checkDb(`INSERT INTO organization_service_access(organization_id, status)
    SELECT id, 'suspended' FROM organizations WHERE slug='trovan-synthetic-enrollment-001';`);
  await assert.rejects(enroll(a), /no longer matches/);
  assert.equal(checkDb(`SELECT a.status FROM organization_service_access a JOIN organizations o
    ON o.id=a.organization_id WHERE o.slug='trovan-synthetic-enrollment-001';`), 'suspended');
  checkDb(`UPDATE organization_service_access SET status='active' WHERE organization_id IN
    (SELECT id FROM organizations WHERE slug='trovan-synthetic-enrollment-001');`);
  assert.equal((await enroll()).receipt, first.receipt);
  const ownerScope = "organization_id IN (SELECT id FROM organizations WHERE slug='trovan-synthetic-enrollment-001')";
  checkDb(`UPDATE organization_memberships SET role='VIEWER', roles='["VIEWER"]' WHERE ${ownerScope};`);
  await assert.rejects(enroll(), /no longer matches/);
  await assert.rejects(enroll(a), /no longer matches/);
  assert.equal(checkDb(`SELECT role,roles FROM organization_memberships WHERE ${ownerScope};`), 'VIEWER|["VIEWER"]');
  assert.equal(rowCounts(), committedCounts);
  console.log('PASS: dry-run and confirmation cannot restore withdrawn owner privileges to a current viewer.');
  // Isolate the following inactive-principal check from the membership change.
  checkDb(`UPDATE organization_memberships SET role='OWNER', roles='["OWNER"]' WHERE ${ownerScope};`);
  assert.equal((await enroll()).receipt, first.receipt);
  checkDb("UPDATE app_users SET is_active=false WHERE external_id='user_trovan_fixture_001' AND auth_provider='workos';");
  await assert.rejects(enroll(a), /no longer matches/);
  assert.equal(checkDb("SELECT is_active FROM app_users WHERE external_id='user_trovan_fixture_001' AND auth_provider='workos';"), 'f');
  console.log('PASS: retry cannot restore service or reactivate a synthetic owner whose authority has changed.');
});
