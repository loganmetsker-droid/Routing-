import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync, openSync} from 'node:fs';
import {PassThrough, Readable, Writable} from 'node:stream';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {serve, settings, target} from './protected-operations/command.mjs';
import {reviewDigest} from './protected-operations/integrity.mjs';

const denied = /^Error: Protected rehearsal denied$/;
const credentials = {token:'private-fixture',totp:'654321',digest:'a'.repeat(64)};
const login = JSON.stringify(credentials)+'\n';
const action = '{"action":"inspect"}\n';
const actor = name=>({
  userId:randomUUID(),sessionId:randomUUID(),membershipId:randomUUID(),membershipRole:'ADMIN',
  externalId:'user_'+name,email:name+'@example.test',providerSessionId:'session_'+name,factorId:'auth_factor_'+name,
});

function config() {
  const r = {
    mode:'protected-operations',environment:'staging',realm:'workos-staging',
    revision:'1'.repeat(40),candidateHash:'2'.repeat(64),orderHash:'3'.repeat(64),
    database:'test_staging',databaseHost:'database.example.test',databaseRole:'operator',
    staffClient:'client_staff',customerClient:'client_customer',operatorOrg:randomUUID(),
    workosOrg:'org_staff',fleetId:randomUUID(),fleetSlug:'synthetic-test',fleetName:'Test',
    serviceTimezone:'UTC',requestId:randomUUID(),orderRef:'test-1',recoveryOwner:'user_recovery',
    owner:{id:'user_owner',organizationId:'org_fleet',email:'owner@example.test',emailVerified:true},
    preparer:actor('preparer'),approver:actor('approver'),staff:actor('staff'),finance:actor('finance'),
    opens:Date.now()-1000,closes:Date.now()+60000,
  };
  return {
    NODE_ENV:'staging', AUTH_PROVIDER:'workos', TROVAN_PROTECTED_WORKOS_ENABLED:'1',
    TROVAN_PROTECTED_OPERATIONS:'staging-only', TROVAN_SUPPORT_WRITES_ENABLED:'false',
    SELF_SERVE_BILLING_ENABLED:'false', TROVAN_OPERATOR_ORGANIZATION_ID:r.operatorOrg,
    STAFF_WORKOS_CLIENT_ID:r.staffClient, WORKOS_CLIENT_ID:r.customerClient,
    TROVAN_OPERATIONS_REVIEW_SHA256:reviewDigest(r), TROVAN_OPERATIONS_REVISION:r.revision,
    TROVAN_OPERATIONS_CANDIDATE_SHA256:r.candidateHash, TROVAN_OPERATIONS_ORDER_SHA256:r.orderHash,
    TROVAN_OPERATOR_WORKOS_USER_IDS:r.staff.externalId, TROVAN_OPERATIONS_ROLE:'staff',
    TROVAN_OPERATIONS_REVIEW:JSON.stringify(r), JWT_SECRET:'x'.repeat(32),
    TROVAN_OPERATIONS_DATABASE_PASSWORD:'y'.repeat(32),
    WORKOS_API_KEY:'sk_test_customer', STAFF_WORKOS_API_KEY:'sk_test_staff',
  };
}

test('settings require an open, separately keyed staging environment with no connection overrides',()=>{
  const env = config();
  assert.deepEqual(settings(env),JSON.parse(env.TROVAN_OPERATIONS_REVIEW));
  for (const patch of [
    {TROVAN_PROTECTED_OPERATIONS:'off'}, {TROVAN_PROTECTED_WORKOS_ENABLED:'0'},
    {TROVAN_OPERATIONS_ROLE:'customer'}, {TROVAN_OPERATIONS_REVIEW:'private-invalid-json'},
    {JWT_SECRET:'x'.repeat(31)}, {TROVAN_OPERATIONS_DATABASE_PASSWORD:'y'.repeat(15)},
    {TROVAN_OPERATIONS_DATABASE_PASSWORD:env.JWT_SECRET}, {STAFF_WORKOS_API_KEY:env.WORKOS_API_KEY},
    {STAFF_WORKOS_API_KEY:'sk_live_invalid'}, {WORKOS_API_KEY:undefined}, {NODE_TLS_REJECT_UNAUTHORIZED:'0'},
    {DATABASE_URL:'forbidden'}, {PGOPTIONS:'forbidden'}, {NODE_USE_ENV_PROXY:'1'}, {NODE_EXTRA_CA_CERTS:'other'},
  ]) assert.throws(()=>settings({...env,...patch}),denied,Object.keys(patch)[0]);
});

test('Finance cannot reuse a provider key for both Stripe and WorkOS',()=>{
  const env = config();
  const finance = JSON.parse(env.TROVAN_OPERATIONS_REVIEW).finance;
  Object.assign(env,{ TROVAN_OPERATIONS_ROLE:'finance', TROVAN_OPERATOR_WORKOS_USER_IDS:finance.externalId,
    TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS:finance.externalId,TROVAN_FINANCE_BINDING_ENABLED:'true',
    TROVAN_REVENUE_TERMS_ENABLED:'true',TROVAN_FINANCE_BINDING_ORDER_SHA256:'f'.repeat(64),
    STRIPE_SECRET_KEY:'rk_test_synthetic' });
  assert.ok(settings(env));
  for (const key of [env.STAFF_WORKOS_API_KEY,env.WORKOS_API_KEY]) {
    assert.throws(()=>settings({...env,STRIPE_SECRET_KEY:key}),denied);
  }
});

test('target requires the pinned role, database and a valid clock from the restricted TLS connection',async()=>{
  const r = settings(config());
  const row = {db:r.database,caller:r.databaseRole,now:new Date()};
  const manager = rows=>({query:async sql=>{
    for (const clause of ['pg_stat_ssl','pid=pg_backend_pid()','AND ssl','NOT p.rolsuper','NOT p.rolcreaterole',
      'NOT p.rolcreatedb','NOT p.rolbypassrls','session_user=current_user']) assert.ok(sql.includes(clause));
    return rows;
  }});
  assert.equal(await target(manager([row]),r),row.now.getTime());
  for (const rows of [[],[{...row,db:'other'}],[{...row,caller:'other'}],[{...row,now:new Date(NaN)}]])
    await assert.rejects(target(manager(rows),r),denied);
});

function pipe(chunks,opts={}) {
  const input = chunks ? Readable.from(chunks,{objectMode:false}) : new PassThrough();
  const state = {opened:0,closed:0,requests:[],lines:[]};
  const output = new Writable({
    highWaterMark:opts.highWaterMark ?? 1,
    write(chunk,encoding,done) {
      if (opts.write) return opts.write(this,done);
      state.lines.push(JSON.parse(chunk.toString()));
      setImmediate(done);
    },
  });
  const open = async data=>{
    state.opened++;
    if (opts.denyLogin || JSON.stringify(data)!==JSON.stringify(credentials)) throw new Error(credentials.token);
    return {
      expires:opts.expires ?? Date.now()+60000,
      async request(message) {
        state.requests.push(message);
        return opts.request ? opts.request(message) : {ok:true};
      },
      async close() { state.closed++; },
    };
  };
  return {input,output,state,run:()=>serve(input,output,open,opts.closes ?? Date.now()+60000)};
}

test('fragmented UTF-8 frames use one session; output contains only the bounded deadline and results',async()=>{
  const closes = Date.now()+60000;
  const bytes = Buffer.from(login+'{"name":"Café"}\n'+action);
  const split = bytes.indexOf('é')+1;
  const {state,run} = pipe([bytes.subarray(0,4),bytes.subarray(4,split),bytes.subarray(split)],
    {closes,expires:closes+60000});
  await run();
  assert.deepEqual(state,{opened:1,closed:1,requests:[{name:'Café'},{action:'inspect'}],
    lines:[{ready:true,expires:closes},{ok:true},{ok:true}]});
});

test('TTY, empty, malformed, incomplete and expired login never obtain a session',async()=>{
  for (const side of ['input','output']) {
    const p = pipe([login]);
    p[side].isTTY = true;
    await assert.rejects(p.run(),denied);
    assert.equal(p.state.opened,0);
  }
  for (const chunks of [[],[login.trim()],['private-invalid-json\n'],['x'.repeat(8193)+'\n']]) {
    const p = pipe(chunks);
    await assert.rejects(p.run(),denied);
    assert.equal(p.state.opened,0);
  }
  const expired = pipe([login],{closes:Date.now()-1});
  await assert.rejects(expired.run(),denied);
  assert.equal(expired.state.opened,0);
  const rejected = pipe([login,action],{denyLogin:true});
  await assert.rejects(rejected.run(),denied);
  assert.deepEqual(rejected.state,{opened:1,closed:0,requests:[],lines:[]});
});

test('8192 bytes is a per-frame bound, not a character count; invalid or truncated continuation closes access',async()=>{
  const max = '"'+ 'é'.repeat(4095) +'"';
  const complete = pipe([login,max+'\n']);
  await complete.run();
  assert.equal(complete.state.requests.length,1);
  for (const bad of [' '+max+'\n',Buffer.from([34,255,34,10]),action.trim(),'{"token":"private-invalid"}x\n']) {
    const {run,state} = pipe([login,bad]);
    await assert.rejects(run(),denied);
    assert.equal(state.closed,1);
    assert.deepEqual(state.requests,[]);
    assert.equal(state.lines.length,1);
  }
});

test('runtime kill switch denies remaining pipelined requests and causes exactly one close',async()=>{
  const env = config();
  const {run,state} = pipe([login+action.repeat(3)],{request(){
    settings(env);
    env.TROVAN_PROTECTED_OPERATIONS='off';
    return {ok:true};
  }});
  await assert.rejects(run(),denied);
  assert.equal(state.closed,1);
  assert.equal(state.requests.length,2);
  assert.equal(state.lines.length,2);
  assert.deepEqual(state.lines[1],{ok:true});
});

test('disconnect, delayed writer failure, blocked writer and idle login all revoke the pipe', {timeout:3000},async()=>{
  const closed = pipe([login]);
  closed.output.destroy();
  await assert.rejects(closed.run(),denied);
  assert.equal(closed.state.opened,0);
  for (const options of [
    {highWaterMark:65536,write(_,done){process.nextTick(()=>done(new Error(credentials.token)));}},
    {write(stream){setImmediate(()=>stream.destroy());}},
    {write(){},expires:Date.now()+150},
  ]) {
    const p = pipe([login+action],options);
    await assert.rejects(p.run(),denied);
    assert.equal(p.state.closed,1);
    assert.deepEqual(p.state.requests,[]);
  }
  const idle = pipe(null,{expires:Date.now()+75});
  idle.input.write(login);
  await assert.rejects(idle.run(),denied);
  assert.equal(idle.state.closed,1);
});

test('a buffered operation finishing past its deadline emits no result and closes once',async t=>{
  const initial = Date.now();
  let now = initial;
  t.mock.method(Date,'now',()=>now);
  const {run,state} = pipe([login+action.repeat(2)],{
    expires:initial+5000,
    request(){ now += 5000; return {ok:true}; },
  });
  await assert.rejects(run(),denied);
  assert.deepEqual(state.lines,[{ready:true,expires:initial+5000}]);
  assert.equal(state.requests.length,1);
  assert.equal(state.closed,1);
});

test('CLI refuses file input or invalid settings with only a fixed, non-sensitive error',()=>{
  const file = openSync(new URL(import.meta.url),'r');
  try {
    for (const stdin of ['pipe',file]) {
      const result = spawnSync(process.execPath,[fileURLToPath(new URL('./protected-operations/command.mjs',import.meta.url))],{
        env:{TROVAN_OPERATIONS_REVIEW:credentials.token},stdio:[stdin,'pipe','pipe'],
        encoding:'utf8',timeout:5000,
      });
      assert.equal(result.status,1);
      assert.equal(result.stdout,'');
      assert.equal(result.stderr,'Protected operation unavailable. Inspect existing receipts before any retry.\n');
    }
  } finally { closeSync(file); }
});
