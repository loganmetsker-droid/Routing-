import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requirePin } from './integrity.mjs';

// These are internal transactions, never HTTP entry points. The caller holds the
// decision and authority locks and checks the pinned actors and window before
// and after each call. Requests cannot supply or override the receipt source.
export async function enrollment(manager,r,actor,action,digest,deadline,expectedReceipt) {
  requirePin(r.environment === 'staging' && r.mode === 'protected-operations' && r.realm === 'workos-staging' &&
    r.fleetName && r.serviceTimezone);
  return transact(manager,r,actor,action,digest,deadline,expectedReceipt,'protected_operations');
}

export async function rehearsalEnrollment(manager,r,actor,action,digest,deadline,expectedReceipt) {
  requirePin(r.environment === 'staging' && r.mode === 'protected-rehearsal' && r.realm === 'synthetic-workos' &&
    process.env.NODE_ENV === 'test' && process.env.TROVAN_PROTECTED_REHEARSAL === 'local-synthetic');
  return transact(manager,r,actor,action,digest,deadline,expectedReceipt,'protected_rehearsal');
}

// The append-only decisions live on the operator org; only the final receipt
// belongs to the enrolled fleet.
async function transact(manager,r,actor,action,digest,deadline,expectedReceipt,source,fresh=false) {
  const local = source === 'protected_rehearsal';
  const fleetName = local ? 'Synthetic rehearsal fleet' : r.fleetName;
  const timezone = local ? 'UTC' : r.serviceTimezone;
  const preparer = r.preparer.userId, approver = r.approver.userId, staff = r.staff.userId;
  requirePin(preparer && approver && staff && new Set([preparer,approver,staff]).size === 3 &&
    r.operatorOrg !== r.fleetId);
  const authorized = {
    prepare:[preparer], approve:[approver], execute:[preparer],
    revoke:[preparer,approver], inspect:[preparer,approver], verifyStaffTarget:[staff],
    reviewWithdrawal:local ? [] : [preparer,approver],
  };
  requirePin(Object.hasOwn(authorized,action) && authorized[action].includes(actor.userId));
  const history = (written = null) => manager.query(`SELECT id,actor_id,actor_type,entity_id,organization_id,action,source,previous_value,new_value
    FROM audit_logs WHERE source=$4 AND entity_type='first_owner_enrollment'
    AND (entity_id=$1 OR new_value->>'orderRef'=$2 OR new_value->>'orderHash'=$3)
    AND ($5::uuid IS NULL OR id<>$5 OR new_value=$6::jsonb) ORDER BY id`,
  [r.requestId,r.orderRef,r.orderHash,source,written?.id ?? null,written?.new_value ?? null]);
  const events = await history();
  const receiptValue = (expires,details) => ({ digest,orderRef:r.orderRef,orderHash:r.orderHash,
    revision:r.revision,recoveryOwner:r.recoveryOwner,expires,...details });
  const seen = new Map();
  for (const event of events) {
    const key = event.action, value = event.new_value;
    const expected = key === 'enrollment.approve' ? approver : preparer;
    requirePin(['enrollment.prepare','enrollment.approve','enrollment.revoke','enrollment.execute'].includes(key) &&
      !seen.has(key) && event.source === source && event.previous_value === null &&
      event.actor_type === 'trovan_operator' && event.entity_id === r.requestId &&
      Number.isSafeInteger(value?.expires) && value.expires > r.opens && value.expires <= r.closes &&
      event.organization_id === (key === 'enrollment.execute' ? r.fleetId : r.operatorOrg) &&
      (event.actor_id === expected || (key === 'enrollment.revoke' && event.actor_id === approver)));
    seen.set(key,event);
  }
  const prepared = seen.get('enrollment.prepare'), approved = seen.get('enrollment.approve');
  const revoked = seen.get('enrollment.revoke'), applied = seen.get('enrollment.execute');
  const matches = (event,details) => isDeepStrictEqual(event.new_value,receiptValue(event.new_value.expires,details));
  if (prepared) requirePin(matches(prepared));
  if (approved) requirePin(prepared && matches(approved,{ preparation:prepared.id }) &&
    approved.new_value.expires <= prepared.new_value.expires);
  if (revoked) requirePin(prepared && !applied && matches(revoked,{ preparation:prepared.id,approval:approved?.id ?? null }));
  if (applied) {
    const { ownerUserId,membershipId } = applied.new_value;
    requirePin(approved && ownerUserId && membershipId && matches(applied,{
      ownerUserId,membershipId,approval:approved.id,approvedBy:approver }) &&
      applied.new_value.expires <= approved.new_value.expires);
  }
  const pending = applied || revoked ? null : approved ?? prepared;
  // A withdrawn identity or expired decision must never become actionable
  // again. A still-authorized operator may inspect only its ID to cancel it.
  if (action === 'reviewWithdrawal') {
    requirePin(pending);
    return {decisionReceipt:pending.id};
  }
  // Consumed decisions are historical receipts; pending ones must still
  // be live even after waiting for locks and the final directory recheck.
  if (!applied && !revoked && action !== 'revoke') {
    if (prepared) deadline.limit(prepared.new_value.expires);
    if (approved) deadline.limit(approved.new_value.expires);
  }
  const audit = async (details = {}) => {
    const id = randomUUID();
    const event = { id,organization_id:action === 'execute' ? r.fleetId : r.operatorOrg,
      actor_id:actor.userId,actor_type:'trovan_operator',entity_id:r.requestId,action:'enrollment.'+action,
      source,previous_value:null,new_value:receiptValue(deadline.at,details) };
    const inserted = await manager.query(`INSERT INTO audit_logs(id,organization_id,actor_id,actor_type,entity_type,entity_id,action,source,new_value)
      VALUES ($1,$2,$3,'trovan_operator','first_owner_enrollment',$4,$5,$6,$7) RETURNING id`,
    [id,event.organization_id,event.actor_id,event.entity_id,event.action,source,event.new_value]);
    requirePin(inserted.length === 1 && inserted[0].id === id);
    // RETURNING cannot see AFTER INSERT changes. Check the new receipt and
    // ensure earlier decisions (including their clipped deadlines) did not drift.
    const saved = await history(event);
    requirePin(isDeepStrictEqual(saved.find(row=>row.id === id),event) &&
      isDeepStrictEqual(saved.filter(row=>row.id !== id),events));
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
        AND o.name=$9 AND o.service_timezone=$10
        AND NOT EXISTS (SELECT 1 FROM organization_memberships WHERE user_id=u.id AND organization_id<>o.id)
        AND ($11 OR (SELECT count(*) FROM organization_memberships WHERE organization_id=o.id)=1)
        FOR SHARE OF m,u`,
      [r.fleetId,r.fleetSlug,r.owner.organizationId,ownerUserId,r.owner.id,r.owner.email,membershipId,
        action === 'verifyStaffTarget',fleetName,timezone,!local && !fresh]);
      // Staff checks suspension/version under its own lock. Only a later protected
      // read may see other enrolled users; execution creates exactly one owner.
      requirePin(rows.length === 1 && rows[0].id === membershipId);
    }
    return { status:applied ? 'applied' : revoked ? 'revoked' : approved ? 'approved' : prepared ? 'prepared' : 'new',
      receipt:applied?.id, digest, decisionReceipt:pending?.id ?? null, decisionExpires:pending?.new_value.expires ?? null };
  }
  requirePin(!applied && !revoked);
  // The static review digest does not identify which decision was seen.
  // Match the last inspected step while holding the decision locks.
  if (action === 'prepare') requirePin(expectedReceipt === null);
  else requirePin(typeof expectedReceipt === 'string' && expectedReceipt === pending?.id);
  if (action === 'revoke') {
    requirePin(prepared);
    return { status:'revoked', receipt:await audit({ preparation:prepared.id,approval:approved?.id ?? null }) };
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
    VALUES ($1,$2,$3,$4,$5)`,
  [r.fleetId,fleetName,r.fleetSlug,timezone,{ identity:{ workosOrganizationId:r.owner.organizationId } }]);
  await manager.query(`INSERT INTO app_users(id,email,display_name,auth_provider,external_id,is_active)
    VALUES ($1,$2,$3,'workos',$4,true)`,[ownerUserId,r.owner.email,local ? 'Synthetic owner' : 'Fleet owner',r.owner.id]);
  await manager.query(`INSERT INTO organization_memberships(id,organization_id,user_id,role,roles,is_default)
    VALUES ($1,$2,$3,'OWNER','["OWNER"]'::jsonb,true)`,[membershipId,r.fleetId,ownerUserId]);
  const receipt = await audit({ ownerUserId,membershipId,approval:approved.id,approvedBy:approved.actor_id });
  // Check the actual saved identity, membership and linked receipt before commit.
  const saved = await transact(manager,r,actor,'inspect',digest,deadline,undefined,source,true);
  requirePin(saved.receipt === receipt);
  return { status:'applied',receipt };
}
