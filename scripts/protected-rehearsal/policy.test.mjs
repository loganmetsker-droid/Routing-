import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sealReview, checkRuntime, reviewDigest, writes } from './policy.mjs';

import { simulatedWorkOS } from './identity.mjs';
import { openDesk } from './desk.mjs';

const identity = name => ({ externalId: 'user_synthetic_'+name, userId: randomUUID(),
  membershipId: randomUUID(), membershipRole:'OWNER', sessionId: randomUUID(), providerSessionId: 'session_'+randomUUID() });
const review = {
  mode: 'protected-rehearsal', environment: 'staging', realm: 'synthetic-workos',
  origin: 'https://staff-staging.example.test', apiOrigin: 'https://api-staging.example.test',
  revision: '3'.repeat(40), candidateHash: 'e'.repeat(64), operatorOrg: randomUUID(),
  fleetId: randomUUID(), fleetSlug: 'synthetic-rehearsal', requestId: randomUUID(),
  orderRef: 'synthetic-order-1', orderHash: '7'.repeat(64), recoveryOwner: 'user_synthetic_recovery',
  owner: { id: 'user_synthetic_owner', organizationId: 'org_synthetic_fleet',
    email: 'owner@example.test', emailVerified: true },
  preparer: identity('alice'), approver: identity('bob'), staff: identity('operator'),
  opens: 1800000000000, closes: 1800000600000,
};
const seal = sealReview(review);
test('every operator, including Staff, must have an independent account and login', () => {
  for (const key of Object.keys(review.staff).filter(key=>key!=='membershipRole')) {
    for (const peer of [review.preparer,review.approver]) {
      assert.throws(()=>sealReview({...review,staff:{...review.staff,[key]:peer[key]}}),key);
    }
  }
});
const runtime = { enabled: true, mode: review.mode, environment: review.environment, realm: review.realm,
  origin: review.origin, apiOrigin: review.apiOrigin, revision: review.revision,
  candidateHash: review.candidateHash, reviewedDigest: reviewDigest(seal), fleetId: review.fleetId,
  staffSession: review.staff.sessionId, staffExternalId: review.staff.externalId,
  operatorOrg: review.operatorOrg };
test('synthetic review requires every pin, no alternate production or ordinary staging mode', () => {
  for (const k of Object.keys(review)) assert.throws(() => sealReview({ ...review, [k]: undefined }), k);
  for (const who of ['preparer', 'approver', 'staff', 'owner']) {
    for (const k of Object.keys(review[who])) assert.throws(() => sealReview({ ...review,
      [who]: { ...review[who], [k]: undefined } }), who+'.'+k);
  }
  for (const key of ['externalId','userId','membershipId','sessionId','providerSessionId']) assert.throws(() => sealReview({ ...review,
    approver: { ...review.approver, [key]: review.preparer[key] } }), key);
  for (const change of [{ mode: 'production' }, { environment: 'production' }, {mode:'staff-staging'},
    { origin: 'https://staff-staging.example.test.evil.test' }, { opens: NaN }, { closes: review.opens + 900001 },
    { fleetId: review.operatorOrg }, { extra: true }, {owner: {...review.owner, emailVerified:false}},
    { owner: {...review.owner, id: review.staff.externalId} }]) assert.throws(() => sealReview({...review,...change}));
});
test('build receipt, operator, window, target, runtime kill switch and both origins are mandatory', () => {
  const check = (changes, time = review.opens) => checkRuntime(seal,{...runtime,...changes}, review.origin, time);
  check({}); check({}, review.closes-1);
  for (const key of Object.keys(runtime)) for (const invalid of [undefined, 'wrong']) {
    assert.throws(() => check({[key]:invalid}), key);
  }
  for (const time of [NaN,review.opens-1,review.closes]) assert.throws(() => check({},time));
  assert.throws(() => checkRuntime(seal,runtime,undefined,review.opens));
  assert.throws(() => checkRuntime(seal,runtime,review.origin+'/',review.opens));
  assert.throws(() => checkRuntime(sealReview({...review, orderRef:'synthetic-order-2'}),runtime,review.origin,review.opens));
  assert.throws(() => {seal.owner.id='other';});
  assert.deepEqual([...writes].sort(),['acknowledgeException','assignInitialRouteDriver',
    'correctCustomerContact','renameCustomer','renameJobCustomer']);
  assert.ok(Object.isFrozen(writes));
});
test('cannot reuse a synthetic customer as the internal recovery operator', () => {
  assert.throws(()=>sealReview({...review,recoveryOwner:review.owner.id}));
});
test('local Staff server is off by default before opening any listener', async () => {
  await assert.rejects(openDesk({review}), /Protected rehearsal denied/);
});
test('simulated WorkOS binds the issuer, client, account, login, role, nonce, order and expiry', () => {
  const now = Date.now();
  const current = {...review,opens:now-1000,closes:now+90000};
  const provider = simulatedWorkOS(current,{});
  for (const fault of [{iss:'https://other.example.test'}, {aud:'other'}, {aud:['client_synthetic_staff','other']},
    {sub:current.staff.externalId}, {sid:current.approver.providerSessionId}, {org_id:randomUUID()},
    {membership:'ADMIN'}, {email_verified:false}, {active:false}, {nonce:'different'}, {kind:'owner'},
    {review:'0'.repeat(64)}, {exp:0}, {exp:Math.floor(now/1000)+150}]) {
    const code = provider.issue('preparer',fault);
    assert.throws(()=>provider.redeem(code));
    assert.throws(()=>provider.redeem(code));
  }
  const code = provider.issue('approver');
  const login = provider.redeem(code);
  assert.throws(()=>provider.redeem(code));
  assert.throws(()=>simulatedWorkOS(current,{}).current(login));
  assert.throws(()=>provider.current({...login,role:'preparer'}));
  assert.equal(provider.current(login).userId,review.approver.userId);
  provider.revoke('approver');
  assert.throws(()=>provider.current(login));
  assert.throws(()=>simulatedWorkOS({...current,staff:current.preparer},{}));
});
test('directory requires an active verified synthetic owner in the reviewed organization', async () => {
  const now = Date.now();
  const record = {owner:review.owner, active:true, verified:true, realm:review.realm};
  const provider = simulatedWorkOS({...review,opens:now-1000,closes:now+60000},record);
  const lookup = () => provider.lookup(review.owner.id,review.owner.organizationId);
  assert.deepEqual((await lookup()).owner,review.owner);
  await assert.rejects(provider.lookup(review.owner.id,'org_synthetic_other'));
  record.verified = false;
  await assert.rejects(lookup());
  record.verified = true;
  record.active = false;
  await assert.rejects(lookup());
});
