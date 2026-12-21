import { randomUUID } from 'node:crypto';
import { requirePin } from './policy.mjs';

// Called only inside the guarded transaction. The append-only decision history
// lives on the operator org; only the final receipt belongs to the new fleet.
export async function enrollment(manager,r,actor,action,digest,deadline) {
  const events = await manager.query(`SELECT id,actor_id,actor_type,entity_id,organization_id,action,new_value FROM audit_logs
    WHERE source='protected_rehearsal' AND entity_type='first_owner_enrollment'
    AND (entity_id=$1 OR new_value->>'orderRef'=$2 OR new_value->>'orderHash'=$3)`,
  [r.requestId,r.orderRef,r.orderHash]);
  const seen = new Map();
  for (const event of events) {
    const key = event.action;
    const expected = key === 'enrollment.approve' ? r.approver.userId : r.preparer.userId;
    const value = event.new_value;
    requirePin(['enrollment.prepare','enrollment.approve','enrollment.revoke','enrollment.execute'].includes(key) &&
      !seen.has(key) && event.actor_type === 'trovan_operator' && event.entity_id === r.requestId &&
      value?.digest === digest && value.orderRef === r.orderRef && value.orderHash === r.orderHash &&
      value.revision === r.revision && value.recoveryOwner === r.recoveryOwner &&
      Number.isSafeInteger(value.expires) && value.expires > r.opens && value.expires <= r.closes &&
      event.organization_id === (key === 'enrollment.execute' ? r.fleetId : r.operatorOrg) &&
      (event.actor_id === expected || (key === 'enrollment.revoke' && event.actor_id === r.approver.userId)));
    seen.set(key,event);
  }
  const prepared = seen.get('enrollment.prepare'), approved = seen.get('enrollment.approve');
  const revoked = seen.get('enrollment.revoke'), applied = seen.get('enrollment.execute');
  if (approved) requirePin(prepared && approved.new_value.preparation === prepared.id);
  if (revoked) requirePin(prepared && !applied && revoked.new_value.preparation === prepared.id);
  if (applied) requirePin(approved && applied.new_value.approval === approved.id &&
    applied.new_value.approvedBy === r.approver.userId);
  // Consumed decisions are historical receipts; pending ones must still
  // be live even after waiting for locks and the final directory recheck.
  if (!applied && !revoked && action !== 'revoke') {
    if (prepared) deadline.limit(prepared.new_value.expires);
    if (approved) deadline.limit(approved.new_value.expires);
  }
  const audit = async (details = {}) => {
    const id = randomUUID();
    const inserted = await manager.query(`INSERT INTO audit_logs(id,organization_id,actor_id,actor_type,entity_type,entity_id,action,source,new_value)
      VALUES ($1,$2,$3,'trovan_operator','first_owner_enrollment',$4,$5,'protected_rehearsal',$6) RETURNING id`,
    [id,action === 'execute' ? r.fleetId : r.operatorOrg,actor.userId,r.requestId,'enrollment.'+action,
      { digest,orderRef:r.orderRef,orderHash:r.orderHash,revision:r.revision,recoveryOwner:r.recoveryOwner,
        expires:deadline.at,...details }]);
    requirePin(inserted.length === 1 && inserted[0].id === id);
    return id;
  };
  // A target without the matching receipt is not a fresh or actionable
  // request. Still allow withdrawal of a pending decision during recovery.
  if (!applied && !revoked && action !== 'revoke') {
    const [conflict] = await manager.query(`SELECT 1 WHERE EXISTS (
      SELECT 1 FROM organizations WHERE id=$1 OR slug=$2 OR settings->'identity'->>'workosOrganizationId'=$3)
      OR EXISTS (SELECT 1 FROM app_users WHERE external_id=$4 OR lower(trim(email))=$5)
      OR EXISTS (SELECT 1 FROM organization_service_access WHERE organization_id=$1)
      OR EXISTS (SELECT 1 FROM workos_revocations WHERE kind='user' AND subject_id=$4)`,
    [r.fleetId,r.fleetSlug,r.owner.organizationId,r.owner.id,r.owner.email]);
    requirePin(!conflict);
  }
  if (action === 'inspect' || action === 'verifyStaffTarget') {
    if (action === 'verifyStaffTarget') requirePin(applied);
    if (applied) {
      const { membershipId,ownerUserId } = applied.new_value;
      const rows = await manager.query(`SELECT m.id FROM organization_memberships m
        JOIN app_users u ON u.id=m.user_id JOIN organizations o ON o.id=m.organization_id
        LEFT JOIN organization_service_access a ON a.organization_id=o.id
        WHERE o.id=$1 AND o.slug=$2 AND o.settings->'identity'->>'workosOrganizationId'=$3
        AND u.id=$4 AND u.auth_provider='workos' AND u.external_id=$5 AND u.email=$6 AND u.is_active
        AND m.id=$7 AND m.role='OWNER' AND m.roles='["OWNER"]'::jsonb AND m.is_default
        AND ($8 OR a.status IS NULL OR a.status='active')
        AND NOT EXISTS (SELECT 1 FROM workos_revocations WHERE kind='user' AND subject_id=$5)
        AND NOT EXISTS (SELECT 1 FROM organizations WHERE id<>$1 AND settings->'identity'->>'workosOrganizationId'=$3)
        AND NOT EXISTS (SELECT 1 FROM app_users WHERE id<>$4 AND (external_id=$5 OR lower(trim(email))=$6))
        AND (SELECT count(*) FROM organization_memberships WHERE organization_id=o.id)=1
        FOR SHARE OF m,u`,
      [r.fleetId,r.fleetSlug,r.owner.organizationId,ownerUserId,r.owner.id,r.owner.email,membershipId,
        action === 'verifyStaffTarget']); // Staff service checks suspension and version under its own lock.
      requirePin(rows.length === 1);
    }
    return { status:applied ? 'applied' : revoked ? 'revoked' : approved ? 'approved' : prepared ? 'prepared' : 'new',
      receipt:applied?.id, digest };
  }
  requirePin(!applied && !revoked);
  if (action === 'revoke') {
    requirePin(prepared);
    return { status:'revoked', receipt:await audit({ preparation:prepared.id }) };
  }
  if (action === 'prepare') {
    requirePin(events.length === 0);
    return { status:'prepared',receipt:await audit() };
  }
  const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
  requirePin(prepared && prepared.new_value.expires > now.getTime());
  if (action === 'approve') {
    requirePin(!approved && events.length === 1 && prepared.actor_id !== actor.userId);
    return { status:'approved', receipt:await audit({ preparation:prepared.id }) };
  }
  requirePin(action === 'execute' && events.length === 2 && approved &&
    approved.new_value.preparation === prepared.id && approved.new_value.expires > now.getTime());
  const ownerUserId = randomUUID(), membershipId = randomUUID();
  await manager.query(`INSERT INTO organizations(id,name,slug,service_timezone,settings)
    VALUES ($1,'Synthetic rehearsal fleet',$2,'UTC',$3)`,
  [r.fleetId,r.fleetSlug,{ identity:{ workosOrganizationId:r.owner.organizationId } }]);
  await manager.query(`INSERT INTO app_users(id,email,display_name,auth_provider,external_id,is_active)
    VALUES ($1,$2,'Synthetic owner','workos',$3,true)`,[ownerUserId,r.owner.email,r.owner.id]);
  await manager.query(`INSERT INTO organization_memberships(id,organization_id,user_id,role,roles,is_default)
    VALUES ($1,$2,$3,'OWNER','["OWNER"]'::jsonb,true)`,[membershipId,r.fleetId,ownerUserId]);
  const receipt = await audit({ ownerUserId,membershipId,approval:approved.id,approvedBy:approved.actor_id });
  // Check the actual saved identity, membership and linked receipt before commit.
  await enrollment(manager,r,actor,'inspect',digest,deadline);
  return { status:'applied',receipt };
}
