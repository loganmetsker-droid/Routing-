// Local Staff build and HTTP boundary. Never mount on a shared listener.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {checkRuntime, requirePin, reviewDigest, sealReview, writes} from './policy.mjs';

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
function exact(data, fields) {
  const keys = fields.split(' ');
  requirePin(data && Object.getPrototypeOf(data) === Object.prototype &&
    Object.keys(data).length === keys.length && keys.every(k=>Object.hasOwn(data,k)));
}
// Always construct the review from audited server reads. No editable fields
// travel with confirmation; stale values are checked again by the write service.
async function preview(action, recordId, body, read) {
  const one = (rows,id=recordId) => {
    requirePin(rows.length === 1 && rows[0].id === id);
    return rows[0];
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
async function payload(req) {
  requirePin(req.headers['content-type'] === 'application/json' &&
    Number(req.headers['content-length']) <= 8192 && !req.headers['transfer-encoding']);
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  return JSON.parse(Buffer.concat(parts).toString());
}

export async function openDesk({review, live, identity, invoke, token}) {
  requirePin(process.env.NODE_ENV === 'test' && process.env.TROVAN_PROTECTED_REHEARSAL === 'local-synthetic' &&
    process.env.TROVAN_REHEARSAL_BROWSER === '1');
  const r = sealReview(review), digest = reviewDigest(r);
  checkRuntime(r,live,r.origin,Date.now());
  const files = new Map([['/', 'index.html', 'text/html'], ['/desk.js','desk.js','text/javascript'],
    ['/desk.css','desk.css','text/css']].map(([path,file,type]) =>
    [path, {type, data:readFileSync(new URL('./staff/'+file, import.meta.url))}]));
  const sessions = new Map();
  const cookie = 'trovan_local_'+randomBytes(12).toString('hex');
  const cookiePolicy = '; HttpOnly; SameSite=Strict; Path=/';
  const publicInfo = {digest, closes:r.closes, fleet:r.fleetSlug, request:r.requestId, revision:r.revision,
    candidateHash:r.candidateHash, recovery:r.recoveryOwner};
  function check(login) {
    checkRuntime(r,live,r.origin,Date.now());
    const actor = identity.current(login.identity);
    requirePin(live.eligible.includes(actor.externalId) && login.expires > Date.now());
    return actor;
  }
  async function operate(login, data) {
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
    if (action === 'review') {
      exact(data,'action');
      if (role === 'staff') {
        login.proposal = null;
        if (login.grant) await run('checkAvailability',login.grant);
        else await run('verifyOperator');
        return {...publicInfo, role, active:Boolean(login.grant), closes:login.expires};
      }
      login.inspected = undefined;
      const state = await run('inspect');
      login.inspected = state.decisionReceipt;
      return {...publicInfo, role, closes:login.expires, owner:r.owner, order:r.orderRef, orderHash:r.orderHash,
        preparer:r.preparer.externalId, approver:r.approver.externalId, ...state};
    }
    requirePin(data.digest === digest);
    if (enrollment.includes(action)) {
      exact(data,'action digest confirmed expectedReceipt');
      requirePin(data.confirmed === true && role !== 'staff' &&
        login.inspected !== undefined && login.inspected === data.expectedReceipt);
      login.inspected = undefined;
      return run(action,{expectedReceipt:data.expectedReceipt});
    }
    requirePin(role === 'staff');
    if (action === 'start') {
      exact(data,'action digest confirmed reason');
      requirePin(!login.grant && data.confirmed === true && typeof data.reason === 'string');
      const result = await run(action,{confirmed:true,body:{reason:data.reason}});
      login.grant = {sessionId:result.id,capabilityToken:result.capabilityToken};
      login.expires = result.expiresAt.getTime();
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
  }
  const server = createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    const json = value=>{
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(value));
    };
    try {
      requirePin(req.headers.host === host);
      const file = files.get(req.url);
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type',file.type+'; charset=utf-8');
        return res.end(file.data);
      }
      requirePin(req.method === 'POST' && req.url === '/operation' && req.headers.origin === origin &&
        req.headers['sec-fetch-site'] === 'same-origin');
      const data = await payload(req);
      const found = (req.headers.cookie || '').split('; ').filter(s=>s.startsWith(cookie+'='));
      requirePin(found.length <= 1);
      const key = found[0]?.slice(cookie.length+1);
      if (data.action === 'login') {
        exact(data,'action code');
        requirePin(!sessions.has(key));
        const verified = identity.redeem(data.code);
        const login = {identity:verified,expires:verified.expires};
        login.token = token(check(login), {}, verified.expires/1000-Math.floor(Date.now()/1000));
        const review = await operate(login,{action:'review'});
        const id = randomBytes(32).toString('base64url');
        sessions.set(id,login);
        res.setHeader('Set-Cookie',cookie+'='+id+cookiePolicy);
        return json(review);
      }
      const login = sessions.get(key);
      if (data.action === 'review' && !login) {
        exact(data,'action');
        return json({signedOut:true});
      }
      requirePin(login && !login.busy);
      login.busy = true;
      try {
        if (data.action === 'logout') {
          exact(data,'action');
          // On an uncertain close retain only the retry path. Never discard
          // the session cookie until the durable exit has been verified.
          // An expired grant cannot authorize even an exit. Clear local
          // identity without representing expiry as an audited early close.
          const expired = Boolean(login.grant && login.expires <= Date.now());
          if (login.grant && !expired) await operate(login,{action:'end',digest});
          identity.revoke(login.identity.role);
          sessions.delete(key);
          res.setHeader('Set-Cookie',cookie+'=; Max-Age=0'+cookiePolicy);
          return json({signedOut:true,expired});
        }
        check(login);
        const result = await operate(login,data);
        check(login);
        json(result);
      } finally { login.busy = false; }
    } catch {
      res.statusCode = 403;
      json({denied:true});
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const host = '127.0.0.1:'+server.address().port, origin = 'http://'+host;
  return {origin, close:async()=>{
    sessions.clear();
    server.close();
    server.closeIdleConnections();
    await once(server,'close');
  }};
}
