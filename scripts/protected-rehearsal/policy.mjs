// Server-side only. No deployable Staff build mode or browser flag enables this adapter.
import { createHash } from 'node:crypto';

export const writes = Object.freeze(['renameCustomer', 'correctCustomerContact', 'renameJobCustomer',
  'assignInitialRouteDriver', 'acknowledgeException']);
export function requirePin(ok) {
  if (!ok) throw new Error('Protected rehearsal denied');
}
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const syntheticUser = v => typeof v === 'string' && /^user_synthetic_[a-z0-9_]{1,60}$/.test(v);
function exact(obj, keys) {
  requirePin(obj && Object.getPrototypeOf(obj) === Object.prototype &&
    Object.keys(obj).sort().join(' ') === keys.split(' ').sort().join(' ') &&
    keys.split(' ').every(k => Object.hasOwn(obj,k)));
}
export function sealReview(input) {
  const r = structuredClone(input);
  exact(r, 'mode environment realm origin apiOrigin revision candidateHash operatorOrg fleetId fleetSlug requestId orderRef orderHash recoveryOwner owner preparer approver staff opens closes');
  requirePin(r.mode === 'protected-rehearsal' && r.environment === 'staging' && r.realm === 'synthetic-workos' &&
    r.origin === 'https://staff-staging.example.test' && r.apiOrigin === 'https://api-staging.example.test' &&
    typeof r.revision === 'string' && /^[a-f0-9]{40}$/.test(r.revision) && digest(r.candidateHash) &&
    uuid(r.operatorOrg) && uuid(r.fleetId) && r.operatorOrg !== r.fleetId && uuid(r.requestId) &&
    typeof r.fleetSlug === 'string' && /^synthetic-[a-z0-9-]{1,50}$/.test(r.fleetSlug) &&
    typeof r.orderRef === 'string' && /^synthetic-order-[a-z0-9-]{1,60}$/.test(r.orderRef) &&
    digest(r.orderHash) && syntheticUser(r.recoveryOwner) &&
    Number.isSafeInteger(r.opens) && Number.isSafeInteger(r.closes) &&
    r.closes > r.opens && r.closes - r.opens <= 15 * 60000);
  exact(r.owner,'id organizationId email emailVerified');
  requirePin(syntheticUser(r.owner.id) && r.owner.id !== r.recoveryOwner && r.owner.emailVerified === true &&
    typeof r.owner.organizationId === 'string' && /^org_synthetic_[a-z0-9_]{1,60}$/.test(r.owner.organizationId) &&
    typeof r.owner.email === 'string' && /^[a-z0-9._+-]{1,64}@example\.test$/.test(r.owner.email));
  Object.freeze(r.owner);
  for (const actor of [r.preparer,r.approver,r.staff]) {
    exact(actor,'externalId userId membershipId membershipRole sessionId providerSessionId');
    requirePin(syntheticUser(actor.externalId) && actor.externalId !== r.owner.id &&
      ['OWNER','ADMIN'].includes(actor.membershipRole) &&
      uuid(actor.userId) && uuid(actor.membershipId) && uuid(actor.sessionId) &&
      typeof actor.providerSessionId === 'string' && actor.providerSessionId.startsWith('session_') &&
      uuid(actor.providerSessionId.slice(8)));
    Object.freeze(actor);
  }
  for (const k of ['externalId','userId','membershipId','sessionId','providerSessionId']) {
    requirePin(new Set([r.preparer[k],r.approver[k],r.staff[k]]).size === 3);
  }
  return Object.freeze(r);
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{'+Object.keys(value).sort().map(k => JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
export function reviewDigest(review) {
  return createHash('sha256').update(canonical(review)).digest('hex');
}
export function checkRuntime(r, env, origin, now) {
  requirePin(env?.enabled === true && r.origin === origin && Number.isSafeInteger(now) &&
    now >= r.opens && now < r.closes && env.reviewedDigest === reviewDigest(r) &&
    env.staffSession === r.staff.sessionId && env.staffExternalId === r.staff.externalId &&
    ['mode','environment','realm','origin','apiOrigin','revision','candidateHash','operatorOrg','fleetId']
      .every(k => env[k] === r[k]));
}
