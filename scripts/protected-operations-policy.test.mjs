import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { reviewDigest } from './protected-operations/integrity.mjs';
import { authorizeRuntime, review, roles } from './protected-operations/policy.mjs';

// Structurally valid, invented server pins. No process.env, database or provider.
const actor = name => ({
  externalId:'user_demo_'+name, email:name+'@example.test', userId:randomUUID(),
  membershipId:randomUUID(), membershipRole:'ADMIN', sessionId:randomUUID(),
  providerSessionId:'session_demo_'+name, factorId:'auth_factor_demo_'+name,
});
const opens = 1800000000000;
const manifest = {
  mode:'protected-operations', environment:'staging', realm:'workos-staging',
  revision:'1'.repeat(40), candidateHash:'2'.repeat(64),
  database:'trovan_staging_fleet', databaseHost:'db.staging.example.test', databaseRole:'staging_operator',
  staffClient:'client_demo_staff', customerClient:'client_demo_customer',
  operatorOrg:randomUUID(), workosOrg:'org_demo_staff', fleetId:randomUUID(),
  fleetSlug:'synthetic-fleet', fleetName:'Synthetic Fleet', serviceTimezone:'America/Denver',
  requestId:randomUUID(), orderRef:'order_test_01', orderHash:'3'.repeat(64), recoveryOwner:'user_demo_recovery',
  owner:{id:'user_demo_owner', organizationId:'org_demo_customer', email:'owner@example.test', emailVerified:true},
  preparer:actor('preparer'), approver:actor('approver'), staff:actor('staff'), finance:actor('finance'),
  opens, closes:opens+15*60000,
};
const r = review(manifest);
const denied = /Protected rehearsal denied/;
const env = {
  NODE_ENV:'staging', AUTH_PROVIDER:'workos', TROVAN_PROTECTED_WORKOS_ENABLED:'1',
  TROVAN_PROTECTED_OPERATIONS:'staging-only', TROVAN_SUPPORT_WRITES_ENABLED:'false',
  SELF_SERVE_BILLING_ENABLED:'false', TROVAN_OPERATOR_ORGANIZATION_ID:r.operatorOrg,
  STAFF_WORKOS_CLIENT_ID:r.staffClient, WORKOS_CLIENT_ID:r.customerClient,
  TROVAN_OPERATIONS_REVIEW_SHA256:reviewDigest(r), TROVAN_OPERATIONS_REVISION:r.revision,
  TROVAN_OPERATIONS_CANDIDATE_SHA256:r.candidateHash, TROVAN_OPERATIONS_ORDER_SHA256:r.orderHash,
  TROVAN_OPERATOR_WORKOS_USER_IDS:roles.map(role=>r[role].externalId).join(','),
};
function runtime(role) {
  return { ...env,TROVAN_OPERATIONS_ROLE:role,...(role === 'finance' ? {
    TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS:r.finance.externalId,
    TROVAN_FINANCE_BINDING_ENABLED:'true', TROVAN_REVENUE_TERMS_ENABLED:'true',
    TROVAN_FINANCE_BINDING_ORDER_SHA256:'a'.repeat(64),
    STRIPE_SECRET_KEY:'rk_test_'+'localfixture',
  } : {}) };
}
const asStaff = runtime('staff');

test('sealed review is independent of later edits, requires exact fields and rejects re-pinning one unreviewed value',()=>{
  const input = structuredClone(manifest);
  const sealed = review(input);
  input.owner.email = 'changed@example.test';
  assert.equal(sealed.owner.email,r.owner.email);
  for (const object of [sealed,sealed.owner,...roles.map(role=>sealed[role])]) assert.ok(Object.isFrozen(object));
  assert.throws(()=>review({...r,token:'unexpected'}),denied);
  for (const key of Object.keys(r)) {
    const copy = structuredClone(r);
    delete copy[key];
    assert.throws(()=>review(copy),denied,key);
  }
  for (const changes of [
    {fleetId:randomUUID()}, {databaseHost:'other.example.test'}, {databaseRole:'other_role'},
    {owner:input.owner}, {approver:actor('replacement')}, {finance:actor('other')},
    {serviceTimezone:'UTC'}, {fleetName:'Another fleet'}, {closes:r.closes-1}, {requestId:randomUUID()},
  ]) {
    const amended = review({...r,...changes});
    assert.throws(()=>authorizeRuntime(amended,asStaff,opens,'staff'),denied);
  }
});

test('protected review excludes ordinary or simulated deployments and cross-bound customer identities',()=>{
  for (const change of [
    {mode:'protected-rehearsal'}, {environment:'production'}, {realm:'synthetic-workos'},
    {database:'trovan_production'}, {database:'trovan_notstaging'}, {databaseHost:'localhost'},
    {staffClient:r.customerClient}, {operatorOrg:r.fleetId}, {workosOrg:r.owner.organizationId},
    {recoveryOwner:r.owner.id}, {fleetSlug:'real-company'}, {fleetName:'  '},
    {owner:{...r.owner,emailVerified:false}}, {owner:{...r.owner,id:'user_synthetic_owner'}},
    {owner:{...r.owner,token:'unexpected'}},
  ]) assert.throws(()=>review({...r,...change}),denied);
  assert.throws(()=>review({...r,serviceTimezone:'Not/A_Timezone'}));
});

test('all four operator roles, customer and recovery owner stay separate, including MFA and session pins',()=>{
  assert.deepEqual(roles,['preparer','approver','staff','finance']);
  for (const role of roles) {
    const invalid = patch=>assert.throws(()=>review({...r,[role]:{...r[role],...patch}}),denied);
    for (const other of roles.filter(name=>name!==role)) {
      for (const key of ['externalId','email','userId','membershipId','sessionId','providerSessionId','factorId'])
        invalid({[key]:r[other][key]});
    }
    for (const patch of [{email:r.owner.email}, {externalId:r.owner.id}, {externalId:r.recoveryOwner},
      {membershipRole:'DRIVER'}, {providerSessionId:'session_synthetic_operator'}, {factorId:undefined},
      {extra:'unreviewed'}]) invalid(patch);
  }
});

test('the maximum fifteen-minute grant is open at its start and closed at its exact end',()=>{
  for (const closes of [opens-1,opens,r.closes+1,Infinity])
    assert.throws(()=>review({...r,closes}),denied);
  for (const role of roles) {
    const config = runtime(role);
    for (const time of [opens,r.closes-1]) {
      const {eligible} = authorizeRuntime(r,config,time,role);
      assert.ok(eligible.includes(r[role].externalId));
    }
    for (const time of [opens-1,opens+0.5,r.closes,r.closes+1,NaN])
      assert.throws(()=>authorizeRuntime(r,config,time,role),denied);
  }
});

test('runtime refuses missing or altered deployment evidence, simulator flags and customer self-serve billing',()=>{
  for (const key of Object.keys(env)) {
    for (const attempt of [undefined,'wrong']) {
      assert.throws(()=>authorizeRuntime(r,{...asStaff,[key]:attempt},opens,'staff'),denied,key);
    }
  }
  for (const change of [
    {NODE_ENV:'production'}, {AUTH_PROVIDER:'local-config'}, {TROVAN_PROTECTED_REHEARSAL:'local-synthetic'},
    {TROVAN_FIRST_OWNER_FIXTURE_ENABLED:'1'}, {TROVAN_SUPPORT_WRITES_ENABLED:'true'},
    {SELF_SERVE_BILLING_ENABLED:'true'}, {STAFF_WORKOS_CLIENT_ID:r.customerClient},
    {TROVAN_OPERATIONS_REVIEW_SHA256:'0'.repeat(64)}, {TROVAN_OPERATOR_ORGANIZATION_ID:r.fleetId},
  ]) {
    for (const role of roles) assert.throws(()=>authorizeRuntime(r,{...runtime(role),...change},opens,role),denied);
  }
});

test('a Finance-only grant and dedicated server role cannot be borrowed by another operator',()=>{
  const finance = runtime('finance');
  for (const field of ['TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS','TROVAN_FINANCE_BINDING_ENABLED',
    'TROVAN_REVENUE_TERMS_ENABLED','TROVAN_FINANCE_BINDING_ORDER_SHA256','STRIPE_SECRET_KEY'])
    assert.throws(()=>authorizeRuntime(r,{...finance,[field]:undefined},opens,'finance'),denied);
  for (const change of [
    {TROVAN_REVENUE_TERMS_ENABLED:'false'}, {TROVAN_FINANCE_BINDING_ENABLED:'false'},
    {TROVAN_FINANCE_BINDING_ORDER_SHA256:'a'.repeat(63)}, {TROVAN_FINANCE_BINDING_ORDER_SHA256:'B'.repeat(64)},
    {STRIPE_SECRET_KEY:'sk_live_'+'fixture'}, {STRIPE_SECRET_KEY:'pk_test_'+'fixture'},
  ]) assert.throws(()=>authorizeRuntime(r,{...finance,...change},opens,'finance'),denied);
  for (const role of ['preparer','approver','staff']) {
    const config = runtime(role);
    assert.throws(()=>authorizeRuntime(r,config,opens,'finance'),denied);
    assert.throws(()=>authorizeRuntime(r,finance,opens,role),denied);
    assert.throws(()=>authorizeRuntime(r,{...config,STRIPE_SECRET_KEY:finance.STRIPE_SECRET_KEY},opens,role),denied);
    assert.throws(()=>authorizeRuntime(r,{...config,TROVAN_FINANCE_BINDING_ENABLED:'true'},opens,role),denied);
    for (const ids of [r[role].externalId,r.finance.externalId+','+r[role].externalId])
      assert.throws(()=>authorizeRuntime(r,{...finance,TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS:ids},opens,'finance'),denied);
  }
  assert.throws(()=>authorizeRuntime(r,{...finance,TROVAN_OPERATOR_WORKOS_USER_IDS:r.staff.externalId},opens,'finance'),denied);
  assert.throws(()=>authorizeRuntime(r,{...finance,TROVAN_OPERATIONS_ROLE:'customer'},opens,'customer'),denied);
});
