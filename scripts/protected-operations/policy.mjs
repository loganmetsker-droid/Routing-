import {exact} from './actions.mjs';
import {requirePin, reviewDigest} from './integrity.mjs';

const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const workos = (id,type) => typeof id === 'string' && id.startsWith(type+'_') &&
  /^[a-zA-Z0-9_-]{1,128}$/.test(id.slice(type.length+1)) && !id.includes('_synthetic_');
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const mailbox = v => typeof v === 'string' && v === v.toLowerCase() && /^[^\s@]+@[^\s@]+$/.test(v);
const identifier = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v);
export const roles = Object.freeze(['preparer','approver','staff','finance']);

// The immutable server review is delivered independently of the private pipe.
// It contains no tokens, MFA codes, API keys or capability secrets.
export function review(input) {
  const r = structuredClone(input);
  exact(r,'mode environment realm revision candidateHash database databaseHost databaseRole staffClient customerClient operatorOrg workosOrg fleetId fleetSlug fleetName serviceTimezone requestId orderRef orderHash recoveryOwner owner preparer approver staff finance opens closes');
  requirePin(r.mode === 'protected-operations' && r.environment === 'staging' && r.realm === 'workos-staging' &&
    typeof r.revision === 'string' && /^[a-f0-9]{40}$/.test(r.revision) && hash(r.candidateHash) &&
    identifier(r.database) && identifier(r.databaseRole) && /(?:^|[-_])staging(?:[-_]|$)/.test(r.database) &&
    typeof r.databaseHost === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(r.databaseHost) &&
    workos(r.staffClient,'client') && workos(r.customerClient,'client') && r.staffClient !== r.customerClient &&
    uuid(r.operatorOrg) && uuid(r.fleetId) && r.operatorOrg !== r.fleetId && workos(r.workosOrg,'org') &&
    uuid(r.requestId) && identifier(r.orderRef) && hash(r.orderHash) && workos(r.recoveryOwner,'user') &&
    typeof r.fleetSlug === 'string' && /^synthetic-[a-z0-9-]{1,50}$/.test(r.fleetSlug) &&
    typeof r.fleetName === 'string' && r.fleetName.length <= 120 && r.fleetName.trim().length &&
    typeof r.serviceTimezone === 'string' && r.serviceTimezone.length > 0 &&
    new Intl.DateTimeFormat('en',{timeZone:r.serviceTimezone}).resolvedOptions().timeZone &&
    Number.isSafeInteger(r.opens) && Number.isSafeInteger(r.closes) &&
    r.closes > r.opens && r.closes - r.opens <= 15*60000);
  exact(r.owner,'id organizationId email emailVerified');
  requirePin(workos(r.owner.id,'user') && workos(r.owner.organizationId,'org') &&
    r.workosOrg !== r.owner.organizationId && mailbox(r.owner.email) && r.owner.emailVerified === true &&
    r.recoveryOwner !== r.owner.id);
  Object.freeze(r.owner);
  for (const role of roles) {
    const pin = r[role];
    exact(pin,'externalId email userId membershipId membershipRole sessionId providerSessionId factorId');
    requirePin(workos(pin.externalId,'user') && workos(pin.providerSessionId,'session') &&
      workos(pin.factorId,'auth_factor') && mailbox(pin.email) && pin.email !== r.owner.email &&
      pin.externalId !== r.owner.id && pin.externalId !== r.recoveryOwner &&
      uuid(pin.userId) && uuid(pin.membershipId) && uuid(pin.sessionId) &&
      ['OWNER','ADMIN'].includes(pin.membershipRole));
    Object.freeze(pin);
  }
  for (const k of ['externalId','email','userId','membershipId','sessionId','providerSessionId','factorId']) {
    requirePin(new Set(roles.map(role=>r[role][k])).size === roles.length);
  }
  return Object.freeze(r);
}

export function authorizeRuntime(r,env,now,role) {
  requirePin(env.NODE_ENV === 'staging' && env.AUTH_PROVIDER === 'workos' &&
    env.TROVAN_PROTECTED_WORKOS_ENABLED === '1' && env.TROVAN_PROTECTED_OPERATIONS === 'staging-only' &&
    !env.TROVAN_PROTECTED_REHEARSAL && !env.TROVAN_FIRST_OWNER_FIXTURE_ENABLED &&
    env.TROVAN_SUPPORT_WRITES_ENABLED === 'false' && env.SELF_SERVE_BILLING_ENABLED === 'false' &&
    env.TROVAN_OPERATOR_ORGANIZATION_ID === r.operatorOrg &&
    env.STAFF_WORKOS_CLIENT_ID === r.staffClient && env.WORKOS_CLIENT_ID === r.customerClient &&
    env.TROVAN_OPERATIONS_REVIEW_SHA256 === reviewDigest(r) &&
    env.TROVAN_OPERATIONS_REVISION === r.revision && env.TROVAN_OPERATIONS_CANDIDATE_SHA256 === r.candidateHash &&
    env.TROVAN_OPERATIONS_ORDER_SHA256 === r.orderHash &&
    Number.isSafeInteger(now) && now >= r.opens && now < r.closes);
  const eligible = (env.TROVAN_OPERATOR_WORKOS_USER_IDS || '').split(',').map(id=>id.trim());
  if (role !== undefined) {
    requirePin(roles.includes(role) && eligible.includes(r[role].externalId) &&
      env.TROVAN_OPERATIONS_ROLE === role);
    if (role === 'finance') requirePin(env.TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS === r.finance.externalId &&
      env.TROVAN_FINANCE_BINDING_ENABLED === 'true' && env.TROVAN_REVENUE_TERMS_ENABLED === 'true' &&
      hash(env.TROVAN_FINANCE_BINDING_ORDER_SHA256) && /^(sk|rk)_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY));
    else requirePin(!env.STRIPE_SECRET_KEY && env.TROVAN_FINANCE_BINDING_ENABLED !== 'true');
  }
  return {eligible};
}
