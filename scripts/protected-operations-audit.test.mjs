import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { verifyEndAudit, verifyReadAudit } from './protected-operations/support.mjs';

const sessionId = randomUUID(), requestId = randomUUID(), fleet = randomUUID(), recordId = randomUUID();
const denied = /Protected rehearsal denied/;
const supportSession = {id:sessionId,expiresAt:new Date('2030-01-01T00:05:00Z')};
function receipt(action,details={}) {
  return {
    action:'support_session.'+action,entity_type:'staff_support_session',entity_id:sessionId,old_value:null,
    new_value:{requestId,targetOrganizationId:fleet,...details},
  };
}

test('exit requires exact prior state, revocation and request; a retry reuses the original receipt',()=>{
  const userId = randomUUID();
  const closed = {revokedByUserId:userId,revokedAt:new Date('2030-01-01T00:03:00Z')};
  const value = {requestId,revokedByUserId:userId,revokedAt:closed.revokedAt.toISOString()};
  const row = {old_value:{revokedAt:null},new_value:value};
  verifyEndAudit(row,closed,userId,requestId);
  verifyEndAudit(row,closed,userId,null);
  assert.throws(()=>verifyEndAudit(row,closed,userId,randomUUID()),denied);
  for (const change of [
    {old_value:null}, {old_value:{revokedAt:null,extra:true}},
    {new_value:{...value,revokedAt:null}}, {new_value:{...value,revokedByUserId:randomUUID()}},
    {new_value:{...value,requestId:'invalid'}}, {new_value:{...value,email:'private@example.test'}},
  ]) for (const expected of [requestId,null]) {
    assert.throws(()=>verifyEndAudit({...row,...change},closed,userId,expected),denied);
  }
  assert.throws(()=>verifyEndAudit(row,{...closed,revokedByUserId:randomUUID()},userId,requestId),denied);
});

test('start receipt must record the service grant before the separate deadline clamp',()=>{
  const op = {action:'start'};
  const result = {id:sessionId, targetOrganizationId:fleet,serviceAccessVersion:2,
    expiresAt:new Date('2030-01-01T00:15:00Z')};
  const row = receipt('start',{serviceAccessVersion:2,expiresAt:'2030-01-01T00:15:00.000Z'});
  verifyReadAudit(row,op,result,fleet,requestId);
  for (const change of [{serviceAccessVersion:1},{expiresAt:supportSession.expiresAt.toISOString()},
    {targetOrganizationId:randomUUID()},{requestId:randomUUID()},{reason:'Not for the audit receipt'}]) {
    assert.throws(()=>verifyReadAudit({...row,new_value:{...row.new_value,...change}},op,result,fleet,requestId),denied);
  }
});

test('a contact disclosure requires the exact session, customer and sanitized audit fields',()=>{
  const op = {action:'readCustomerContact',sessionId,recordId};
  const result = {supportSession,customer:{id:recordId,email:'sample@example.test'}};
  const row = receipt('read_customer_contact',{customerId:recordId});
  verifyReadAudit(row,op,result,fleet,requestId);
  for (const change of [
    {old_value:{}}, {entity_type:'customer'}, {entity_id:randomUUID()}, {action:'support_session.read_recent_customers'},
    {new_value:{...row.new_value,customerId:randomUUID()}}, {new_value:{...row.new_value,email:result.customer.email}},
    {new_value:receipt('read_customer_contact').new_value},
  ]) assert.throws(()=>verifyReadAudit({...row,...change},op,result,fleet,requestId),denied);
  assert.throws(()=>verifyReadAudit(row,op,{...result,customer:{id:randomUUID()}},fleet,requestId),denied);
  assert.throws(()=>verifyReadAudit(row,op,{...result,supportSession:{id:randomUUID()}},fleet,requestId),denied);
});

test('profile, pages and route detail require matching target and page metadata',()=>{
  const op = {action:'readOrganizationProfile',sessionId};
  verifyReadAudit(receipt('read_organization_profile'),op,{supportSession,organization:{id:fleet}},fleet,requestId);
  assert.throws(()=>verifyReadAudit(receipt('read_organization_profile'),op,
    {supportSession,organization:{id:randomUUID()}},fleet,requestId),denied);
  for (const [action,log,collection] of [
    ['readRecentJobs','read_recent_jobs','jobs'], ['readRecentCustomers','read_recent_customers','customers'],
    ['readRecentRoutes','read_recent_routes','routes'], ['readRecentDrivers','read_recent_drivers','drivers'],
    ['readRecentVehicles','read_recent_vehicles','vehicles'], ['readActivity','read_activity','activity'],
    ['readUnresolvedExceptions','read_unresolved_exceptions','exceptions'],
  ]) {
    const row = receipt(log,{resultCount:1,continued:false});
    const result = {supportSession,[collection]:[{id:recordId}]};
    verifyReadAudit(row,{action,sessionId},result,fleet,requestId);
    assert.throws(()=>verifyReadAudit(row,{action,sessionId,after:'cursor'},result,fleet,requestId),denied);
    assert.throws(()=>verifyReadAudit(row,{action,sessionId},{...result,[collection]:[]},fleet,requestId),denied);
  }
  const detail = {action:'readRouteDetail',sessionId,recordId};
  const result = {supportSession,route:{id:recordId},jobs:[{}],stops:[{},{}],truncated:false,stopsTruncated:true};
  const row = receipt('read_route_detail',{routeId:recordId,resultCount:1,stopResultCount:2,truncated:false,stopsTruncated:true});
  verifyReadAudit(row,detail,result,fleet,requestId);
  for (const change of [{stopResultCount:3},{routeId:randomUUID()},{stopsTruncated:false}]) {
    assert.throws(()=>verifyReadAudit({...row,new_value:{...row.new_value,...change}},detail,result,fleet,requestId),denied);
  }
});
