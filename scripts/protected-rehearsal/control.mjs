// Isolated server adapter. Never imported by the application, a Vite build, or a workflow.
import { checkRuntime, requirePin, reviewDigest, sealReview } from './policy.mjs';
import { enrollment } from './enrollment.mjs';
import { checkActor, support } from '../protected-operations/support.mjs';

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
            body, after, confirmed, deadline },enrollment);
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
