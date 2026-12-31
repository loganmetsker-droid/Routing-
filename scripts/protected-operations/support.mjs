import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { requirePin, writes } from './integrity.mjs';
import { verifyWriteAudit } from './staff-audit.mjs';

const req = createRequire(new URL('../../backend/package.json', import.meta.url));
const compiled = path => req('./dist/backend/src/modules/'+path+'.js');
const collections = { readRecentCustomers:'customers',readRecentJobs:'jobs',readRecentRoutes:'routes',
  readRecentDrivers:'drivers',readRecentVehicles:'vehicles',readUnresolvedExceptions:'exceptions',readActivity:'activity' };
const lists = ['readOrganizationProfile',...Object.keys(collections)];
const details = ['readCustomerContact','readRouteDetail'];

// Compare to the returned data, not to the receipt's own claims. In particular,
// a contact disclosure must name the requested record without copying contact
// details into the audit log or exception.
export function verifyReadAudit(row,op,result,fleet,requestId) {
  const {action,sessionId,recordId,after} = op;
  const start = action === 'start';
  requirePin(start || lists.includes(action) || details.includes(action));
  const expected = { requestId,targetOrganizationId:fleet };
  if (start) {
    requirePin(result.targetOrganizationId === fleet && Number.isSafeInteger(result.serviceAccessVersion));
    expected.expiresAt = result.expiresAt.toISOString();
    expected.serviceAccessVersion = result.serviceAccessVersion;
  } else {
    requirePin(result.supportSession.id === sessionId);
    if (action === 'readOrganizationProfile') requirePin(result.organization.id === fleet);
    else if (action === 'readCustomerContact') {
      requirePin(result.customer.id === recordId);
      expected.customerId = recordId;
    } else if (action === 'readRouteDetail') {
      requirePin(result.route.id === recordId);
      Object.assign(expected,{routeId:recordId,resultCount:result.jobs.length,truncated:result.truncated,
        stopResultCount:result.stops.length,stopsTruncated:result.stopsTruncated});
    } else {
      const page = result[collections[action]];
      requirePin(Array.isArray(page));
      expected.resultCount = page.length;
      expected.continued = Boolean(after);
    }
  }
  requirePin(isDeepStrictEqual(row,{
    action:'support_session.'+action.replace(/[A-Z]/g,c=>'_'+c.toLowerCase()),
    entity_type:'staff_support_session',entity_id:start ? result.id : sessionId,old_value:null,new_value:expected,
  }));
}

export function verifyEndAudit(row,closed,userId,expectedRequest) {
  // A retry reads the original correlation ID, not the new attempt's UUID.
  const requestId = expectedRequest === null ? row?.new_value?.requestId : expectedRequest;
  requirePin(typeof requestId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId) &&
    closed.revokedAt instanceof Date && closed.revokedByUserId === userId &&
    isDeepStrictEqual(row,{old_value:{revokedAt:null},new_value:{
      revokedAt:closed.revokedAt.toISOString(),revokedByUserId:userId,requestId,
    }}));
}

// Some service receipts describe the intended update, and contact values are
// deliberately masked. Check the stored result after the audit insert, under
// the same transaction and locks. Never put contact values in diagnostics.
async function verifyStoredWrite(manager,op,row,fleet,userId) {
  const {action,recordId,body} = op;
  const params = [recordId,fleet];
  const audit = row.new_value;
  if (action === 'renameCustomer') {
    const [saved] = await manager.query(`SELECT name FROM customers
      WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`,params);
    requirePin(saved?.name === audit.name);
  } else if (action === 'correctCustomerContact') {
    const [saved] = await manager.query(`SELECT email,phone FROM customers
      WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`,params);
    requirePin(saved && saved.email === body.email && saved.phone === body.phone);
  } else if (action === 'renameJobCustomer') {
    const [saved] = await manager.query(`SELECT customer_name,revision FROM jobs
      WHERE id=$1 AND organization_id=$2 AND archived_at IS NULL AND deleted_at IS NULL
        AND assigned_route_id IS NULL AND status IN ('pending','unscheduled')`,params);
    requirePin(saved?.customer_name === audit.customerName && saved.revision === audit.revision);
  } else if (action === 'acknowledgeException') {
    const [saved] = await manager.query(`SELECT status,revision,acknowledged_by_user_id FROM exceptions
      WHERE id=$1 AND organization_id=$2`,params);
    requirePin(saved?.status === audit.status && saved.revision === audit.revision &&
      saved.acknowledged_by_user_id === userId);
  } else {
    requirePin(action === 'assignInitialRouteDriver');
    const [route] = await manager.query(`SELECT r.job_ids,r.job_count,r.vehicle_id,r.driver_id,
        r.status,r.workflow_status,r.updated_at,d.status AS driver_status,d.current_vehicle_id,
        v.status AS vehicle_status
      FROM routes r JOIN drivers d ON d.id=r.driver_id AND d.organization_id=r.organization_id
      JOIN vehicles v ON v.id=r.vehicle_id AND v.organization_id=r.organization_id
      WHERE r.id=$1 AND r.organization_id=$2 AND r.deleted_at IS NULL
        AND d.deleted_at IS NULL AND v.deleted_at IS NULL`,params);
    const {driver,vehicle,jobs,createdRouteVersions} = audit.effects;
    requirePin(route?.driver_id === driver.id && route.driver_status === driver.status &&
      route.current_vehicle_id === driver.currentVehicleId && route.vehicle_id === vehicle.id &&
      route.vehicle_status === vehicle.status && route.status === audit.status &&
      route.workflow_status === audit.workflowStatus && route.updated_at.toISOString() === audit.updatedAt);
    const assigned = await manager.query(`SELECT id,status,assigned_route_id AS "assignedRouteId" FROM jobs
      WHERE assigned_route_id=$1 AND organization_id=$2 ORDER BY id`,params);
    requirePin(assigned.length > 0 && assigned.length === route.job_count &&
      isDeepStrictEqual([...route.job_ids].sort(),assigned.map(job=>job.id)) && isDeepStrictEqual(assigned,jobs));
    const previous = row.old_value.effects.latestRouteVersion;
    const versions = await manager.query(`SELECT id,version_number AS "versionNumber",status FROM route_versions
      WHERE route_id=$1 AND organization_id=$2 AND version_number >= $3 ORDER BY version_number`,
    [...params,previous?.versionNumber ?? 0]);
    requirePin(isDeepStrictEqual(versions,previous ? [previous,...createdRouteVersions] : createdRouteVersions));
  }
}

export async function checkActor(manager, org, pin, live) {
  const { readCurrentAuthority } = compiled('auth/current-authority');
  const { assertWorkosSessionAllowed } = compiled('auth/workos-revocation.util');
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

export async function support(manager,r,digest,dispatch,op,enrollment) {
  const { StaffSupportSessionsService } = compiled('staff-operations/staff-support-sessions.service');
  // The simulator cannot consume a protected grant (or vice versa).
  const simulated = r.mode === 'protected-rehearsal';
  requirePin(simulated || r.mode === 'protected-operations');
  const source = simulated ? 'protected_rehearsal' : 'protected_operations';
  const binding = simulated ? 'rehearsal.staff_bound' : 'protected.staff_bound';
  const { action,sessionId,capabilityToken,recordId,body } = op;
  const { userId,sessionId:login,externalId } = r.staff;
  const fleet = r.fleetId;
  // A reviewed login alone cannot open another fleet or reuse a previous
  // exercise's grant. Leave suspension/version enforcement to the service
  // so an operator can still explicitly close access after suspension.
  if (action !== 'end') await enrollment(manager,r,r.staff,'verifyStaffTarget',digest,op.deadline);
  const grants = await manager.query(`SELECT a.entity_id,a.new_value,a.actor_type,a.entity_type,
      a.previous_value,s.expires_at,s.revoked_at
    FROM audit_logs a LEFT JOIN staff_support_sessions s ON s.id::text=a.entity_id
      AND s.staff_auth_session_id=$6 AND s.staff_user_id::text=a.actor_id
      AND s.target_organization_id=a.organization_id AND s.ticket_reference=$7
    WHERE a.organization_id=$1 AND a.actor_id=$2 AND a.action=$4 AND a.source=$5
    AND (a.new_value->>'digest'=$3 OR a.new_value->>'requestId'=$7)`,
  [fleet,userId,digest,binding,source,login,r.requestId]);
  requirePin(grants.length <= 1);
  const [grant] = grants;
  const flags = { TROVAN_OPERATOR_ORGANIZATION_ID:r.operatorOrg, TROVAN_OPERATOR_WORKOS_USER_IDS:externalId,
    TROVAN_SUPPORT_READS_ENABLED:'true', TROVAN_SUPPORT_WRITES_ENABLED:writes.includes(action) ? 'true' : 'false' };
  const service = new StaffSupportSessionsService({ transaction: work => work(manager) },
    { get: key => flags[key] }, { dispatchWebhookEvent: async () => {} },
    { assignDriverWithHeldOrganizationLock: (...args) => dispatch.assignDriverWithHeldOrganizationLock(...args),
      notifyDriverAssignmentCommitted: () => {} }); // No outbound delivery or realtime fan-out in rehearsal.
  const request = randomUUID();
  async function requireAudit(id,result) {
    const rows = await manager.query(`SELECT action,entity_type,entity_id,previous_value AS old_value,new_value FROM audit_logs
      WHERE organization_id=$1 AND actor_id=$2 AND actor_type='trovan_operator'
      AND entity_id=$3 AND source='staff_operations' AND new_value->>'requestId'=$4`,
    [fleet,userId,id,request]);
    requirePin(rows.length === 1);
    if (!writes.includes(action)) {
      verifyReadAudit(rows[0],op,result,fleet,request);
    } else {
      requirePin(rows[0].action === writeAudits[action] && rows[0].new_value.targetOrganizationId === fleet);
      verifyWriteAudit(action,rows[0],body,sessionId);
      await verifyStoredWrite(manager,op,rows[0],fleet,userId);
    }
  }
  if (action === 'start') {
    requirePin(!grant && op.confirmed === true);
    const result = await service.start(userId,login,{ organizationId:fleet, reason:body?.reason,
      ticketReference:r.requestId },request);
    await requireAudit(result.id,result);
    op.deadline.limit(result.expiresAt.getTime());
    const expiresAt = new Date(op.deadline.at);
    const clipped = await manager.query('UPDATE staff_support_sessions SET expires_at=$1 WHERE id=$2 RETURNING id',
      [expiresAt,result.id]);
    requirePin(clipped[0].length === 1);
    const inserted = await manager.query(`INSERT INTO audit_logs(id,organization_id,actor_id,actor_type,entity_type,entity_id,
      action,source,new_value) VALUES ($1,$2,$3,'trovan_operator','staff_support_session',$4,
      $6,$7,$5) RETURNING id`,[randomUUID(),fleet,userId,result.id,
      { digest,expiresAt,requestId:r.requestId },binding,source]);
    requirePin(inserted.length === 1);
    const bound = await manager.query(`SELECT a.new_value FROM audit_logs a
      JOIN staff_support_sessions s ON s.id::text=a.entity_id
      WHERE a.id=$1 AND a.organization_id=$2 AND a.actor_id=$3 AND a.actor_type='trovan_operator'
        AND a.entity_type='staff_support_session' AND a.action=$7
        AND a.source=$8 AND a.previous_value IS NULL
        AND s.id=$4 AND s.staff_auth_session_id=$5 AND s.staff_user_id::text=$3
        AND s.target_organization_id=$2 AND s.expires_at=$6 AND s.revoked_at IS NULL
        AND s.ticket_reference=$9 AND s.service_access_version=$10`,
    [inserted[0].id,fleet,userId,result.id,login,expiresAt,binding,source,r.requestId,result.serviceAccessVersion]);
    requirePin(bound.length === 1 && isDeepStrictEqual(bound[0].new_value,
      {digest,expiresAt:expiresAt.toISOString(),requestId:r.requestId}));
    return {...result,expiresAt};
  }
  requirePin(grant && grant.entity_id === sessionId && grant.new_value.requestId === r.requestId &&
    grant.new_value.digest === digest);
  const who = [userId,login,capabilityToken];
  if (action === 'end') {
    const closed = await service.end(sessionId,userId,login,request);
    // A retry returns the original revocation. Verify that receipt rather than
    // requiring a second audit or accepting a revoked row without evidence.
    const rows = await manager.query(`SELECT a.previous_value AS old_value,a.new_value FROM audit_logs a
      JOIN staff_support_sessions s ON s.id::text=a.entity_id AND s.target_organization_id=a.organization_id
        AND s.staff_user_id::text=a.actor_id AND s.staff_auth_session_id=$4
        AND s.revoked_by_user_id=s.staff_user_id AND s.revoked_at=$5
      WHERE a.organization_id=$1 AND a.actor_id=$2 AND a.actor_type='trovan_operator'
        AND a.entity_type='staff_support_session' AND a.entity_id=$3
        AND a.action='support_session.end' AND a.source='staff_operations'`,
    [fleet,userId,sessionId,login,closed.revokedAt]);
    requirePin(rows.length === 1);
    verifyEndAudit(rows[0],closed,userId,grant.revoked_at ? null : request);
    return closed;
  }
  // Explicit exit must remain possible even if receipt metadata has drifted.
  requirePin(grant.actor_type === 'trovan_operator' && grant.entity_type === 'staff_support_session' &&
    grant.previous_value === null && grant.expires_at instanceof Date &&
    isDeepStrictEqual(grant.new_value,{digest,requestId:r.requestId,expiresAt:grant.expires_at.toISOString()}));
  op.deadline.limit(grant.expires_at.getTime());
  if (action === 'checkAvailability') return service.checkAvailability(sessionId,fleet,...who);
  if (lists.includes(action) || details.includes(action)) {
    const result = details.includes(action)
      ? await service[action](sessionId,fleet,recordId,...who,request)
      : await service[action](sessionId,fleet,...who,request,op.after);
    await requireAudit(sessionId,result);
    return result;
  }
  requirePin(writes.includes(action) && op.confirmed === true);
  const result = await service[action](sessionId,fleet,recordId,...who,body,request);
  await requireAudit(recordId,result);
  return result;
}

const writeAudits = {
  renameCustomer:'support_customer.rename',
  correctCustomerContact:'support_customer.correct_contact',
  renameJobCustomer:'support_job.correct_customer_name',
  assignInitialRouteDriver:'support_route.assign_initial_driver',
  acknowledgeException:'support_exception.acknowledge',
};
