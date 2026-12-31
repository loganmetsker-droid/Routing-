import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { enrollment } from './protected-operations/enrollment.mjs';
import { operations } from './protected-operations/actions.mjs';
import { reviewDigest } from './protected-operations/integrity.mjs';
import { enrollment as rehearsal } from './protected-rehearsal/enrollment.mjs';

const denied = /Protected rehearsal denied/;
const pin = () => ({userId:randomUUID()});
const r = {
  mode:'protected-operations', environment:'staging', realm:'workos-staging',
  fleetName:'Sample fleet', fleetSlug:'sample', serviceTimezone:'America/Denver',
  requestId:randomUUID(), operatorOrg:randomUUID(), fleetId:randomUUID(),
  preparer:pin(), approver:pin(), staff:pin(),
  owner:{ id:'user_test', organizationId:'org_test', email:'owner@example.test' },
  orderRef:'test-order', orderHash:'a'.repeat(64), revision:'c'.repeat(40), recoveryOwner:'user_recovery',
  opens:100, closes:1000,
};
const digest = reviewDigest(r);
const preparation = {
  id:randomUUID(), actor_id:r.preparer.userId, actor_type:'trovan_operator', entity_id:r.requestId,
  organization_id:r.operatorOrg, action:'enrollment.prepare', source:'protected_operations', previous_value:null,
  new_value:{ digest,orderRef:r.orderRef,orderHash:r.orderHash,revision:r.revision,recoveryOwner:r.recoveryOwner,expires:800 },
};
const approval = { ...preparation, id:randomUUID(), action:'enrollment.approve', actor_id:r.approver.userId,
  new_value:{ ...preparation.new_value, expires:700, preparation:preparation.id } };

// Restrict the fake to receipt retrieval and a conflict-free target. Actual
// inserts, after-insert triggers and lock races are PostgreSQL harness checks.
function inspect(events, action='inspect', actor=r.preparer, expectedReceipt) {
  const manager = { async query(sql) {
    if (sql.includes('FROM audit_logs')) return events;
    if (sql.startsWith('SELECT 1 WHERE EXISTS')) return [];
    assert.fail('unexpected query: '+sql);
  } };
  const deadline = { at:r.closes, limit(at) { this.at = Math.min(this.at,at); } };
  return enrollment(manager,r,actor,action,digest,deadline,expectedReceipt);
}

test('neither protected enrollment nor its simulator accepts the other review',async()=>{
  const manager = { query:()=>assert.fail('must reject before consulting receipts') };
  await assert.rejects(rehearsal(manager,r,r.preparer,'inspect',digest),denied);
  for (const change of [{mode:'protected-rehearsal'},{realm:'synthetic-workos'},{environment:'production'}]) {
    await assert.rejects(enrollment(manager,{...r,...change},r.preparer,'inspect',digest),denied);
  }
});

test('approval recovery requires an exact protected receipt chain, not just the correct order ID',async()=>{
  const result = await inspect([approval,preparation]);
  assert.equal(result.status,'approved');
  assert.equal(result.decisionReceipt,approval.id);
  assert.equal(result.decisionExpires,700);
  for (const changes of [
    {source:'protected_rehearsal'}, {organization_id:r.fleetId}, {actor_id:r.staff.userId},
    {previous_value:{}}, {new_value:{...preparation.new_value,extra:true}},
    {new_value:{...preparation.new_value,digest:'0'.repeat(64)}},
    {new_value:{...preparation.new_value,expires:600}},
  ]) await assert.rejects(inspect([{...preparation,...changes},approval]),denied);
  await assert.rejects(inspect([approval]),denied);
  await assert.rejects(inspect([preparation,approval,{...approval,id:randomUUID()}]),denied);
  await assert.rejects(inspect([preparation,approval],'revoke',r.approver,preparation.id),denied);
  await assert.rejects(inspect([preparation,approval],'execute',r.approver,approval.id),denied);
  await assert.rejects(inspect([preparation,approval],'verifyStaffTarget',r.staff),denied);
});

test('a withdrawal-only review never authorizes execution or reveals owner data',async()=>{
  const pending = await inspect([preparation,approval],'reviewWithdrawal',r.approver);
  assert.deepEqual(pending,{decisionReceipt:approval.id});
  await assert.rejects(inspect([preparation],'reviewWithdrawal',r.staff),denied);
  await assert.rejects(inspect([],'reviewWithdrawal'),denied);
  const login = {identity:{role:'preparer'}};
  const calls = [];
  const operate = operations(r,async op=>{
    calls.push(op.action);
    return pending;
  });
  assert.deepEqual(await operate(login,{action:'reviewWithdrawal',digest}),pending);
  const confirm = {digest,confirmed:true,expectedReceipt:approval.id};
  await assert.rejects(operate(login,{action:'execute',...confirm}),denied);
  await operate(login,{action:'reviewWithdrawal',digest});
  await operate(login,{action:'revoke',...confirm});
  await assert.rejects(operate(login,{action:'revoke',...confirm}),denied);
  assert.deepEqual(calls,['reviewWithdrawal','reviewWithdrawal','revoke']);
});

test('a Staff grant requires a successful review and consumes it even on a failed start',async()=>{
  const login = {identity:{role:'staff'}};
  let starts=0;
  const operate = operations(r,async op=>{
    if (op.action === 'start') { starts++; throw new Error('unknown outcome'); }
    assert.equal(op.action,'verifyOperator');
  });
  const start = {action:'start',digest,confirmed:true,reason:'Review synthetic job details'};
  await assert.rejects(operate(login,start),denied);
  await operate(login,{action:'review'});
  await assert.rejects(operate(login,start),/unknown outcome/);
  await assert.rejects(operate(login,start),denied);
  assert.equal(starts,1);
});

test('revocation consumes the inspected approval; withdrawal cannot be replayed or converted into access',async()=>{
  const revoked = { ...preparation, id:randomUUID(), action:'enrollment.revoke',
    new_value:{ ...preparation.new_value, preparation:preparation.id,approval:approval.id } };
  const history = [preparation,approval,revoked];
  const result = await inspect(history,'inspect',r.approver);
  assert.equal(result.status,'revoked');
  assert.equal(result.decisionReceipt,null);
  for (const action of ['execute','revoke']) await assert.rejects(inspect(history,action,r.preparer,approval.id),denied);
  await assert.rejects(inspect(history,'verifyStaffTarget',r.staff),denied);
  await assert.rejects(inspect([preparation,revoked]),denied);
});
