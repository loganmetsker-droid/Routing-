// In-process test double only. No provider URL, key, callback or account input.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { requirePin, reviewDigest, sealReview } from './policy.mjs';

const { JwtService } = createRequire(new URL('../../backend/package.json', import.meta.url))('@nestjs/jwt');
const opaque = () => randomBytes(32).toString('base64url');
const issuer = 'https://workos.example.test';
const audience = 'client_synthetic_staff';
const roles = ['preparer', 'approver', 'staff'];

export function simulatedWorkOS(review, directoryRecord) {
  const r = sealReview(review);
  const digest = reviewDigest(r);
  const provider = new JwtService({secret:opaque()});
  const codes = new Map();
  const revoked = new Set();
  const sign = payload => provider.sign({iss:issuer, aud:audience, review:digest,
    exp:Math.floor(r.closes/1000), ...payload});
  function verify(assertion, kind) {
    const claims = provider.verify(assertion,{ algorithms:['HS256'], issuer, audience });
    requirePin(claims.kind === kind && claims.review === digest && claims.aud === audience &&
      Number.isSafeInteger(claims.exp) && claims.exp*1000 <= r.closes &&
      Date.now() >= r.opens && Date.now() < r.closes);
    return claims;
  }
  function current(identity) {
    const {role, nonce, assertion} = identity;
    const claims = verify(assertion, 'operator');
    requirePin(roles.includes(role));
    const actor = r[role];
    requirePin(!revoked.has(role) && claims.nonce === nonce && claims.sub === actor.externalId &&
      claims.sid === actor.providerSessionId && claims.org_id === r.operatorOrg &&
      claims.membership === actor.membershipRole && claims.active === true && claims.email_verified === true);
    return actor;
  }
  return {
    // The test driver alone owns issuance and fault injection, never an HTTP route.
    issue(role, faults = {}) {
      requirePin(roles.includes(role));
      const actor = r[role], code = opaque(), nonce = opaque();
      const assertion = sign({kind:'operator', nonce, sub:actor.externalId, sid:actor.providerSessionId,
        org_id:r.operatorOrg, membership:actor.membershipRole, active:true, email_verified:true, ...faults});
      codes.set(code, {role, nonce, assertion, until:Date.now()+30000});
      return code;
    },
    redeem(code) {
      const identity = codes.get(code);
      codes.delete(code);
      requirePin(identity && Date.now() < identity.until);
      current(identity);
      return Object.freeze({...identity,expires:verify(identity.assertion,'operator').exp*1000});
    },
    current,
    revoke(role) { revoked.add(role); },
    eligible: () => roles.filter(role => !revoked.has(role)).map(role => r[role].externalId),
    async lookup(userId, orgId) {
      const {owner, realm, active, verified, orderRef, orderHash, requestId} = directoryRecord;
      const result = verify(sign({kind:'owner', owner, realm, active, verified}), 'owner');
      requirePin(result.owner.id === userId && result.owner.organizationId === orgId &&
        result.owner.emailVerified === true && result.active === true && result.verified === true);
      // Order evidence remains independent of the simulated identity assertion.
      return {owner:result.owner, realm:result.realm, active, verified, orderRef, orderHash, requestId};
    },
  };
}
