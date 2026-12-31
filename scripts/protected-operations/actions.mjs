import { randomBytes } from 'node:crypto';
import { requirePin, reviewDigest, writes } from './integrity.mjs';

const enrollment = ['prepare','approve','execute','revoke'];
const reads = ['readOrganizationProfile','readRecentCustomers','readRecentJobs','readRecentRoutes',
  'readRecentDrivers','readUnresolvedExceptions','readActivity','checkAvailability'];
const fields = {
  renameCustomer:'expectedName name',
  correctCustomerContact:'expectedEmail expectedPhone email phone',
  renameJobCustomer:'expectedCustomerName expectedRevision customerName',
  assignInitialRouteDriver:'driverId expectedUpdatedAt',
  acknowledgeException:'expectedRevision',
};
export function exact(data, fields) {
  const keys = fields.split(' ');
  requirePin(data && Object.getPrototypeOf(data) === Object.prototype &&
    Object.keys(data).length === keys.length && keys.every(k=>Object.hasOwn(data,k)));
}
// Always construct the review from audited server reads. No editable fields
// travel with confirmation; stale values are checked again by the write service.
async function preview(action, recordId, body, read) {
  const one = (rows,id=recordId) => {
    const matches = rows.filter(row => row.id === id);
    requirePin(matches.length === 1);
    return matches[0];
  };
  const changed = (name, before, after) => {
    requirePin(before !== after && (after === null ||
      (typeof after === 'string' && after.length > 0 && after === after.trim())));
    return [name,before,after];
  };
  if (action === 'renameCustomer') {
    const row = one((await read('readRecentCustomers')).customers);
    requirePin(row.name === body.expectedName && body.name !== null);
    return [changed('Customer name',row.name,body.name)];
  }
  if (action === 'correctCustomerContact') {
    const {customer:c} = await read('readCustomerContact',{recordId});
    requirePin(c.id === recordId && body.expectedEmail === c.email && body.expectedPhone === c.phone);
    const changes = [];
    if (body.email !== c.email) changes.push(changed('Email',c.email,body.email));
    if (body.phone !== c.phone) changes.push(changed('Phone',c.phone,body.phone));
    requirePin(changes.length);
    return changes;
  }
  if (action === 'renameJobCustomer') {
    const row = one((await read('readRecentJobs')).jobs);
    requirePin(row.customerName === body.expectedCustomerName && row.revision === body.expectedRevision &&
      body.customerName !== null);
    return [changed('Job customer label',row.customerName,body.customerName)];
  }
  if (action === 'assignInitialRouteDriver') {
    const row = one((await read('readRecentRoutes')).routes);
    const driver = one((await read('readRecentDrivers')).drivers,body.driverId);
    requirePin(!row.driverId && row.updatedAt.toISOString() === body.expectedUpdatedAt);
    return [changed('Initial driver',null,driver.firstName+' '+driver.lastName+' · '+driver.id)];
  }
  requirePin(action === 'acknowledgeException');
  const row = one((await read('readUnresolvedExceptions')).exceptions);
  requirePin(row.revision === body.expectedRevision && row.status === 'OPEN');
  return [changed(row.code,'Open','Acknowledged')];
}

export function operations(r,invoke) {
  const digest = reviewDigest(r);
  const publicInfo = {digest, closes:r.closes, fleet:r.fleetSlug, request:r.requestId, revision:r.revision,
    candidateHash:r.candidateHash, recovery:r.recoveryOwner};
  return async function operate(login, data) {
    const {action} = data;
    const role = login.identity.role;
    const run = (op, extra={}) => invoke({action:op, token:login.token, organizationId:r.fleetId,
      confirmation:digest, origin:r.origin, ...extra});
    // An ambiguous exit can only be reconciled, never refreshed back into
    // the workspace. Keep the capability private for an idempotent retry.
    if (login.closing && action !== 'end') {
      exact(data,'action');
      requirePin(action === 'review');
      return {closing:true,digest,role,closes:login.expires};
    }
    if (action === 'reviewWithdrawal') {
      exact(data,'action digest');
      requirePin(data.digest === digest && r.mode === 'protected-operations' &&
        (role === 'preparer' || role === 'approver'));
      login.inspected = undefined;
      const {decisionReceipt} = await run('reviewWithdrawal');
      login.inspected = {receipt:decisionReceipt,withdrawalOnly:true};
      return {decisionReceipt};
    }
    if (action === 'review') {
      exact(data,'action');
      if (role === 'staff') {
        login.proposal = null;
        login.reviewed = false;
        if (login.grant) await run('checkAvailability',login.grant);
        else {
          await run('verifyOperator');
          login.reviewed = true;
        }
        return {...publicInfo, role, active:Boolean(login.grant), closes:login.expires};
      }
      login.inspected = undefined;
      const state = await run('inspect');
      login.inspected = {receipt:state.decisionReceipt,withdrawalOnly:false};
      return {...publicInfo, role, closes:login.expires, owner:r.owner, order:r.orderRef, orderHash:r.orderHash,
        preparer:r.preparer.externalId, approver:r.approver.externalId, ...state};
    }
    requirePin(data.digest === digest);
    if (enrollment.includes(action)) {
      exact(data,'action digest confirmed expectedReceipt');
      const inspected = login.inspected;
      requirePin(data.confirmed === true && role !== 'staff' && inspected &&
        (!inspected.withdrawalOnly || action === 'revoke') && inspected.receipt === data.expectedReceipt);
      // A mismatched request cannot consume a different reviewed receipt. Once
      // dispatched, even an uncertain result requires independent readback.
      login.inspected = undefined;
      return run(action,{expectedReceipt:data.expectedReceipt});
    }
    requirePin(role === 'staff');
    if (action === 'start') {
      exact(data,'action digest confirmed reason');
      requirePin(login.reviewed && !login.grant && data.confirmed === true && typeof data.reason === 'string');
      login.reviewed = false;
      const result = await run(action,{confirmed:true,body:{reason:data.reason}});
      login.grant = {sessionId:result.id,capabilityToken:result.capabilityToken};
      login.expires = Math.min(login.expires,result.expiresAt.getTime());
      return {expires:login.expires};
    }
    if (action === 'end') {
      exact(data,'action digest');
      if (login.ended) return {closed:true};
      requirePin(login.grant);
      login.closing = true;
      login.proposal = null;
      const ended = await run(action,login.grant);
      requirePin(ended.revokedAt);
      login.grant = null;
      login.ended = true;
      return {closed:true};
    }
    requirePin(login.grant);
    if (reads.includes(action)) {
      exact(data,'action digest');
      return run(action,login.grant);
    }
    requirePin(typeof data.recordId === 'string' && /^[0-9a-f-]{36}$/.test(data.recordId));
    if (action === 'readCustomerContact') {
      exact(data,'action digest recordId');
      return run(action,{...login.grant,recordId:data.recordId});
    }
    if (action === 'preview') {
      login.proposal = null;
      exact(data,'action digest recordId correction body');
      const {correction,recordId,body} = data;
      requirePin(writes.includes(correction));
      exact(body,fields[correction]);
      const changes = await preview(correction,recordId,body,
        (read,options)=>run(read,{...login.grant,...options}));
      const id = randomBytes(24).toString('base64url');
      login.proposal = {id,correction,recordId,body};
      return {id,changes};
    }
    const proposal = login.proposal;
    login.proposal = null;
    exact(data,'action digest recordId confirmed proposalId');
    requirePin(data.confirmed === true && proposal && proposal.id === data.proposalId &&
      proposal.correction === action && proposal.recordId === data.recordId);
    await run(action,{...login.grant,recordId:data.recordId,confirmed:true,body:proposal.body});
    return {saved:true};
  };
}
