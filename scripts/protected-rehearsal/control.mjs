// Isolated server adapter. Never imported by the application, a Vite build, or a workflow.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { checkRuntime, requirePin, reviewDigest, sealReview, writes } from './policy.mjs';
import { enrollment } from './enrollment.mjs';
import { verifyWriteAudit } from './staff-audit.mjs';

const req = createRequire(new URL('../../backend/package.json', import.meta.url));
const compiled = path => req('./dist/backend/src/modules/'+path+'.js');
const { readCurrentAuthority } = compiled('auth/current-authority');
const { assertWorkosSessionAllowed } = compiled('auth/workos-revocation.util');
const { StaffSupportSessionsService } = compiled('staff-operations/staff-support-sessions.service');
const lists = ['readOrganizationProfile','readRecentCustomers','readRecentJobs','readRecentRoutes',
  'readRecentDrivers','readRecentVehicles','readUnresolvedExceptions','readActivity'];
const details = ['readCustomerContact','readRouteDetail'];

async function checkActor(manager, org, pin, live) {
  requirePin(live.eligible?.includes(pin.externalId));
  const [row] = await manager.query(`SELECT u.external_id, s.provider_session_id, s.auth_provider
    FROM app_users u JOIN auth_sessions s ON s.user_id=u.id
    JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=s.organization_id
    WHERE u.id=$1 AND u.is_active AND u.auth_provider='workos' AND s.auth_provider='workos'
    AND s.id=$2 AND s.organization_id=$3 AND s.revoked_at IS NULL AND m.id=$4
    FOR UPDATE OF u,s,m`,[pin.userId,pin.sessionId,org,pin.membershipId]);
  requirePin(row && row.external_id === pin.externalId && row.provider_session_id === pin.providerSessionId);
  const { user,membership,roles } = await readCurrentAuthority(manager,pin.userId,org);
  requirePin(membership.role === pin.membershipRole && roles.length === 1 && roles[0] === pin.membershipRole);
  await assertWorkosSessionAllowed(manager,{ authProvider: row.auth_provider,
    providerSessionId: row.provider_session_id },user);
}

// Gate, operation, capability expiry and audits all use ONE transaction. Never
// register an enabled global ConfigService or mint a customer impersonation JWT.
export function createRehearsal({ review, db, runtime, verifier, directory, dispatch }) {
  const r = sealReview(review), digest = reviewDigest(r);
  const { host, database, type } = db.options;
  requirePin(process.env.NODE_ENV === 'test' && process.env.TROVAN_PROTECTED_REHEARSAL === 'local-synthetic' &&
    type === 'postgres' && host === '127.0.0.1' && /^trovan6_audit_fleet_[a-f0-9]{10}$/.test(database));
  return async ({ token, origin, confirmation, organizationId, action, sessionId,
    capabilityToken, recordId, body, after, confirmed, expectedReceipt }) => {
    requirePin(confirmation === digest && organizationId === r.fleetId && typeof token === 'string' && token.length <= 4096);
    const claims = verifier.verify(token,{ algorithms:['HS256'] });
    const isEnrollment = ['prepare','approve','execute','revoke','inspect'].includes(action);
    const asApprover = action === 'approve' ||
      (['revoke','inspect'].includes(action) && claims.sub === r.approver.userId);
    const actor = isEnrollment ? (asApprover ? r.approver : r.preparer) : r.staff;
    requirePin(claims.sub === actor.userId && claims.sid === actor.sessionId &&
      claims.organizationId === r.operatorOrg && claims.authProvider === 'workos' &&
      claims.authAudience === 'staff' && Number.isSafeInteger(claims.exp));
    return db.transaction(async manager => {
      const deadline = {
        at: Math.min(r.closes,claims.exp*1000),
        limit(at) {
          requirePin(Number.isSafeInteger(at));
          this.at = Math.min(this.at,at);
        },
      };
      const required = isEnrollment && ['execute','approve'].includes(action) ? [r.preparer,r.approver] : [actor];
      async function guard() {
        const [{ name, now }] = await manager.query('SELECT current_database() AS name, clock_timestamp() AS now');
        const live = runtime();
        checkRuntime(r,live,origin,now.getTime());
        requirePin(name === database && deadline.at > now.getTime() && Array.isArray(live.eligible));
        for (const pin of required) await checkActor(manager,r.operatorOrg,pin,live);
        if (!['revoke','end'].includes(action)) {
          const binding = await directory(r.owner.id,r.owner.organizationId);
          requirePin(binding?.realm === r.realm && binding.active === true && binding.verified === true &&
            reviewDigest(binding.owner) === reviewDigest(r.owner) && binding.orderRef === r.orderRef &&
            binding.orderHash === r.orderHash && binding.requestId === r.requestId);
        }
      }
      checkRuntime(r,runtime(),origin,Date.now());
      // Disposable single-fleet store only. Serialize decisions against enrollment,
      // membership edits, service suspension and revocation, including missing rows.
      await manager.query("SET LOCAL lock_timeout = '5s'");
      if (isEnrollment && action !== 'inspect') await manager.query(
        'LOCK TABLE organizations, app_users, organization_memberships, organization_service_access, audit_logs IN SHARE ROW EXCLUSIVE MODE');
      await manager.query('LOCK TABLE workos_revocations IN SHARE MODE');
      await manager.query('SELECT id FROM organizations WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[r.operatorOrg,r.fleetId]);
      await guard();
      // Verify a Staff login before showing the review metadata. This does
      // not open a grant or expose any customer records.
      const result = action === 'verifyOperator' ? {verified:true}
        : isEnrollment ? await enrollment(manager,r,actor,action,digest,deadline,expectedReceipt)
          : await support(manager,r,digest,dispatch,{ action, sessionId, capabilityToken, recordId,
            body, after, confirmed, deadline });
      // Pending authority is a live claim, unlike a historical receipt.
      // Recheck the other pinned operator before presenting it as actionable.
      if (action === 'inspect' && ['prepared','approved'].includes(result.status)) {
        required.push(actor === r.preparer ? r.approver : r.preparer);
      }
      await guard();
      // Directory verification or a contended row lock can outlive a window.
      const [{ end }] = await manager.query('SELECT clock_timestamp() AS "end"');
      const final = runtime();
      checkRuntime(r,final,origin,end.getTime());
      requirePin(Array.isArray(final.eligible) && required.every(pin=>final.eligible.includes(pin.externalId)));
      requirePin(deadline.at > end.getTime());
      return result;
    });
  };
}

async function support(manager,r,digest,dispatch,op) {
  const { action,sessionId,capabilityToken,recordId,body } = op;
  const { userId,sessionId:login,externalId } = r.staff;
  const fleet = r.fleetId;
  // A reviewed login alone cannot open another fleet or reuse a previous
  // exercise's grant. Leave suspension/version enforcement to the service
  // so an operator can still explicitly close access after suspension.
  if (action !== 'end') await enrollment(manager,r,r.staff,'verifyStaffTarget',digest,op.deadline);
  const grants = await manager.query(`SELECT entity_id,new_value FROM audit_logs WHERE organization_id=$1
    AND actor_id=$2 AND action='rehearsal.staff_bound' AND source='protected_rehearsal'
    AND new_value->>'digest'=$3`,[fleet,userId,digest]);
  requirePin(grants.length <= 1);
  const [grant] = grants;
  const flags = { TROVAN_OPERATOR_ORGANIZATION_ID:r.operatorOrg, TROVAN_OPERATOR_WORKOS_USER_IDS:externalId,
    TROVAN_SUPPORT_READS_ENABLED:'true', TROVAN_SUPPORT_WRITES_ENABLED:writes.includes(action) ? 'true' : 'false' };
  const service = new StaffSupportSessionsService({ transaction: work => work(manager) },
    { get: key => flags[key] }, { dispatchWebhookEvent: async () => {} },
    { assignDriverWithHeldOrganizationLock: (...args) => dispatch.assignDriverWithHeldOrganizationLock(...args),
      notifyDriverAssignmentCommitted: () => {} }); // No outbound delivery or realtime fan-out in rehearsal.
  const request = randomUUID();
  async function requireAudit(id,expectedAction) {
    const rows = await manager.query(`SELECT action,entity_type,entity_id,previous_value AS old_value,new_value FROM audit_logs
      WHERE organization_id=$1 AND actor_id=$2 AND actor_type='trovan_operator'
      AND entity_id=$3 AND source='staff_operations' AND new_value->>'requestId'=$4`,
    [fleet,userId,id,request]);
    requirePin(rows.length === 1 && rows[0].action === expectedAction);
    if (writes.includes(action)) {
      requirePin(rows[0].new_value.targetOrganizationId === fleet);
      verifyWriteAudit(action,rows[0],body,sessionId);
      if (action === 'assignInitialRouteDriver') {
        // A plausible receipt alone cannot establish that the right jobs moved.
        const [route] = await manager.query(`SELECT job_ids,job_count,vehicle_id,driver_id FROM routes
          WHERE id=$1 AND organization_id=$2`,[recordId,fleet]);
        const jobs = await manager.query(`SELECT id,status,assigned_route_id AS "assignedRouteId" FROM jobs
          WHERE assigned_route_id=$1 AND organization_id=$2 ORDER BY id`,[recordId,fleet]);
        const audit = rows[0].new_value;
        requirePin(route?.driver_id === body.driverId && route.vehicle_id === audit.vehicleId &&
          jobs.length > 0 && jobs.length === route.job_count &&
          isDeepStrictEqual([...route.job_ids].sort(),jobs.map(job=>job.id)) &&
          isDeepStrictEqual(jobs,audit.effects.jobs));
      }
    }
  }
  if (action === 'start') {
    requirePin(!grant && op.confirmed === true);
    const result = await service.start(userId,login,{ organizationId:fleet, reason:body?.reason,
      ticketReference:r.requestId },request);
    await requireAudit(result.id,'support_session.start');
    op.deadline.limit(result.expiresAt.getTime());
    const expiresAt = new Date(op.deadline.at);
    const clipped = await manager.query('UPDATE staff_support_sessions SET expires_at=$1 WHERE id=$2 RETURNING id',
      [expiresAt,result.id]);
    requirePin(clipped[0].length === 1);
    const inserted = await manager.query(`INSERT INTO audit_logs(id,organization_id,actor_id,actor_type,entity_type,entity_id,
      action,source,new_value) VALUES ($1,$2,$3,'trovan_operator','staff_support_session',$4,
      'rehearsal.staff_bound','protected_rehearsal',$5) RETURNING id`,[randomUUID(),fleet,userId,result.id,
      { digest,expiresAt,requestId:r.requestId }]);
    requirePin(inserted.length === 1);
    const bound = await manager.query(`SELECT a.new_value FROM audit_logs a
      JOIN staff_support_sessions s ON s.id::text=a.entity_id
      WHERE a.id=$1 AND a.organization_id=$2 AND a.actor_id=$3 AND a.actor_type='trovan_operator'
        AND a.entity_type='staff_support_session' AND a.action='rehearsal.staff_bound'
        AND a.source='protected_rehearsal' AND a.previous_value IS NULL
        AND s.id=$4 AND s.staff_auth_session_id=$5 AND s.staff_user_id::text=$3
        AND s.target_organization_id=$2 AND s.expires_at=$6 AND s.revoked_at IS NULL`,
    [inserted[0].id,fleet,userId,result.id,login,expiresAt]);
    requirePin(bound.length === 1 && isDeepStrictEqual(bound[0].new_value,
      {digest,expiresAt:expiresAt.toISOString(),requestId:r.requestId}));
    return {...result,expiresAt};
  }
  requirePin(grant && grant.entity_id === sessionId && grant.new_value.requestId === r.requestId);
  const who = [userId,login,capabilityToken];
  if (action === 'end') {
    const closed = await service.end(sessionId,userId,login,request);
    // A retry returns the original revocation. Verify that receipt rather than
    // requiring a second audit or accepting a revoked row without evidence.
    const rows = await manager.query(`SELECT new_value FROM audit_logs WHERE organization_id=$1
      AND actor_id=$2 AND actor_type='trovan_operator' AND entity_type='staff_support_session'
      AND entity_id=$3 AND action='support_session.end' AND source='staff_operations'`,
    [fleet,userId,sessionId]);
    requirePin(rows.length === 1 && closed.revokedAt && closed.revokedByUserId === userId &&
      rows[0].new_value?.revokedByUserId === userId &&
      rows[0].new_value.revokedAt === closed.revokedAt.toISOString());
    return closed;
  }
  op.deadline.limit(Date.parse(grant.new_value.expiresAt));
  if (action === 'checkAvailability') return service.checkAvailability(sessionId,fleet,...who);
  if (lists.includes(action) || details.includes(action)) {
    const result = details.includes(action)
      ? await service[action](sessionId,fleet,recordId,...who,request)
      : await service[action](sessionId,fleet,...who,request,op.after);
    await requireAudit(sessionId,'support_session.'+action.replace(/[A-Z]/g,c=>'_'+c.toLowerCase()));
    return result;
  }
  requirePin(writes.includes(action) && op.confirmed === true);
  const result = await service[action](sessionId,fleet,recordId,...who,body,request);
  await requireAudit(recordId,writeAudits[action]);
  return result;
}

const writeAudits = {
  renameCustomer:'support_customer.rename',
  correctCustomerContact:'support_customer.correct_contact',
  renameJobCustomer:'support_job.correct_customer_name',
  assignInitialRouteDriver:'support_route.assign_initial_driver',
  acknowledgeException:'support_exception.acknowledge',
};
