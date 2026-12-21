// Standalone opt-in database test. No caller-provided URL, token, secret or provider.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { withFirstOwnerDatabase } from '../first-fleet-local-stack.mjs';
import { createRehearsal } from './control.mjs';
import { reviewDigest, sealReview } from './policy.mjs';

const req = createRequire(new URL('../../backend/package.json',import.meta.url));
const { DataSource } = req('typeorm');
const { JwtService } = req('@nestjs/jwt');
const compiled = path => req('./dist/backend/src/'+path);
if (process.env.NODE_ENV !== 'test' || process.env.TROVAN_PROTECTED_REHEARSAL !== 'local-synthetic' ||
    process.argv.length !== 2) {
  console.error('Protected rehearsal is disabled. Only the local synthetic harness is supported; no arguments accepted.');
  process.exit(1);
}
const git = (...args) => execFileSync('git',args,{ encoding:'utf8' }).trim();
const sha = git('rev-parse','HEAD');
const hash = createHash('sha256').update(sha);
for (const path of git('ls-files','--cached','--others','--exclude-standard','-z').split('\0')
  .filter(path => /^(scripts\/protected-rehearsal\/|backend\/src\/|scripts\/first-fleet-local-stack|scripts\/first-owner-fixture)/.test(path)).sort()) {
  hash.update(path+'\0').update(createHash('sha256').update(readFileSync(path)).digest());
}
const candidateHash = hash.digest('hex');
const pass = label => console.log('PASS '+label);
const unavailable = () => {throw new Error('No outbound integrations in rehearsal');};

async function run({ checkDb }) {
  const database = checkDb('SELECT current_database()');
  assert.match(database,/^trovan6_audit_fleet_[a-f0-9]{10}$/);
  const mapping = execFileSync('docker',['--host',process.env.DOCKER_HOST,'port',database,'5432/tcp'],{encoding:'utf8'}).trim();
  assert.match(mapping,/^127\.0\.0\.1:\d+$/);
  const port = Number(mapping.split(':')[1]);
  const username = 'rehearsal_'+randomBytes(6).toString('hex'), password = randomBytes(24).toString('hex');
  checkDb("CREATE ROLE "+username+" LOGIN PASSWORD '"+password+"'; GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO "+username+"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO "+username+";");
  const Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
  const User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
  const Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
  const Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
  const Support = compiled('modules/staff-operations/entities/staff-support-session.entity.js').StaffSupportSession;
  const Log = compiled('common/audit/audit-log.entity.js').AuditLog;
  const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
  const Job = compiled('modules/jobs/entities/job.entity.js').Job;
  const Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
  const Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
  const Route = compiled('modules/dispatch/entities/route.entity.js').Route;
  const RunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
  const DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
  const Version = compiled('modules/dispatch/entities/route-version.entity.js').RouteVersion;
  const Event = compiled('modules/dispatch/entities/dispatch-event.entity.js').DispatchEvent;
  const Reroute = compiled('modules/dispatch/entities/reroute-request.entity.js').RerouteRequest;
  const DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
  const Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
  const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
  const Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
  const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
  const entities = [Organization, User, Membership, Session, Support, Log, Access, Revocation, Job, Customer,
    Link, Route, RunStop, Driver, Vehicle, Shift, DispatchException, Version, Event, Reroute];

  const options = { type:'postgres', host:'127.0.0.1',port,database,username,password,entities,
    synchronize:false,connectTimeoutMS:4000 };
  const db = await new DataSource(options).initialize();
  try {
    const repo = entity => db.getRepository(entity);
    const dispatchConfig = { get: (key, fallback) => key === 'ROUTING_SERVICE_URL'
      ? 'http://127.0.0.1:1' : key === 'DISPATCH_EVENT_RETENTION_DAYS' ? '0' : fallback };
    const Presentation = compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService;
    const Events = compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService;
    const Versioning = compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService;
    const Optimizer = compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService;
    const presentation = new Presentation();
    const events = new Events(repo(Event), dispatchConfig);
    const versions = new Versioning(repo(Route), repo(Version), events, presentation);
    const optimizer = new Optimizer(repo(Event), events);
    const dispatch = new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job),
      repo(Reroute), repo(Event), repo(Version), { post: unavailable }, dispatchConfig,
      { emitRouteUpdated: unavailable }, {}, events, presentation, versions, optimizer);

    const signer = new JwtService({secret:randomBytes(32).toString('hex')});
    const operatorOrg = (await repo(Organization).save({name:'Synthetic operators',slug:randomUUID()})).id;
    async function actor(name) {
      const externalId = 'user_synthetic_'+name;
      const user = await repo(User).save({ externalId, email:name+'@example.test', displayName:name, authProvider:'workos' });
      const membership = await repo(Membership).save({userId:user.id,organizationId:operatorOrg,role:'OWNER',roles:['OWNER']});
      const providerSessionId = 'session_'+randomUUID();
      const session = await repo(Session).save({userId:user.id,email:user.email,organizationId:operatorOrg,
        authProvider:'workos',providerSessionId,roles:['OWNER']});
      return {userId:user.id,sessionId:session.id,membershipId:membership.id,
        membershipRole:membership.role,externalId,providerSessionId};
    }
    const preparer = await actor('preparer'), approver = await actor('approver'), staff = await actor('staff');
    const token = (who,overrides={},expiresIn='10m') => signer.sign({sub:who.userId,sid:who.sessionId,organizationId:operatorOrg,
      authProvider:'workos',authAudience:'staff', ...overrides},{expiresIn});
    function scenario(changes={}) {
      const id = randomBytes(5).toString('hex');
      const now = Date.now();
      const r = sealReview({ mode:'protected-rehearsal',environment:'staging',realm:'synthetic-workos',
        origin:'https://staff-staging.example.test',apiOrigin:'https://api-staging.example.test',
        revision:sha,candidateHash,operatorOrg,preparer,approver,staff,fleetId:randomUUID(),
        fleetSlug:'synthetic-'+id,orderRef:'synthetic-order-'+id,orderHash:randomBytes(32).toString('hex'),
        requestId:randomUUID(),recoveryOwner:'user_synthetic_recovery',
        owner:{id:'user_synthetic_'+id,organizationId:'org_synthetic_'+id,email:id+'@example.test',emailVerified:true},
        opens:now-1000,closes:now+300000,...changes });
      const confirmation = reviewDigest(r);
      const live = {enabled:true,mode:r.mode,environment:r.environment,realm:r.realm,origin:r.origin,apiOrigin:r.apiOrigin,
        revision:sha,candidateHash,reviewedDigest:confirmation,operatorOrg,fleetId:r.fleetId,
        staffSession:staff.sessionId,staffExternalId:staff.externalId,
        eligible:[preparer.externalId,approver.externalId,staff.externalId]};
      const binding = { owner:r.owner,realm:r.realm,active:true,verified:true,orderRef:r.orderRef,orderHash:r.orderHash,requestId:r.requestId };
      const make = (connection = db, identity) => createRehearsal({review:r, db:connection,
        runtime:()=> identity ? {...live, eligible:live.eligible.filter(id=>identity.eligible().includes(id))} : live,
        verifier:signer, directory:identity?.lookup ?? (async()=>binding), dispatch});
      const invoke = make(db);
      const call = (action,who,extra={},handler=invoke) => handler({action,token:token(who),origin:r.origin,
        organizationId:r.fleetId,confirmation,...extra});
      return {r,live,binding,make,call};
    }
    const fresh = async work => {
      const other = await new DataSource(options).initialize();
      try { return await work(other); } finally { await other.destroy(); }
    };
    async function seedOperations(r) {
      const customer = await db.getRepository(Customer).save({ organizationId: r.fleetId,
        name: 'Scoped correction customer', email: 'before@example.test', phone: '555-0130' });
      const vehicle = await db.getRepository(Vehicle).save({ organizationId: r.fleetId,
        make: 'Synthetic', model: 'Support van', year: 2026,
        licensePlate: `TEST-${randomUUID().slice(0, 8)}` });
      const driver = await db.getRepository(Driver).save({ organizationId: r.fleetId,
        firstName: 'Scoped', lastName: 'Driver', email: `${randomUUID()}@example.test`,
        phone: '555-0131', licenseNumber: `TEST-${randomUUID()}`,
        licenseExpiryDate: new Date('2031-01-01') });
      const route = await db.getRepository(Route).save({ organizationId: r.fleetId,
        vehicleId: vehicle.id, jobIds: [], jobCount: 0, routeData: {
        data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
        planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
        } });
      const exception = await db.getRepository(DispatchException).save({ organizationId: r.fleetId,
        routeId: route.id, code: 'STOP_FAILED', status: 'OPEN', message: 'Private support note' });

      const job = await repo(Job).save({organizationId:r.fleetId,customerName:'Original label',
        pickupAddress:'Test pickup',deliveryAddress:'Test delivery',timeWindowStart:new Date('2030-01-01T10:00:00Z'),
        timeWindowEnd:new Date('2030-01-01T11:00:00Z')});
      return {customer,vehicle,driver,route,exception,job};
    }
    if (process.env.TROVAN_REHEARSAL_BROWSER === '1') {
      const { runBrowser } = await import('./browser.mjs');
      await runBrowser({scenario, seedOperations, fresh, token, pass,
        entities:{Organization, User, Membership, Customer, Job, Route, DispatchException, Log, Support}});
      console.log('Synthetic browser revision',sha,'source fingerprint',candidateHash);
      return;
    }
    const deny = /Protected rehearsal denied/;
    const interrupted = scenario();
    await interrupted.call('prepare',preparer);
    await interrupted.call('approve',approver);
    let lookups = 0;
    const withdrawn = interrupted.make(db,{
      eligible:()=>interrupted.live.eligible,
      lookup:async()=>{
        if (++lookups === 2) interrupted.live.eligible = [preparer.externalId];
        return interrupted.binding;
      },
    });
    const decision = await Promise.allSettled([interrupted.call('execute',preparer,{},withdrawn)]);
    assert.equal(lookups,2);
    await fresh(async other=>{
      assert.equal(await other.getRepository(Organization).countBy({id:interrupted.r.fleetId}),0,
        'fleet committed after approver withdrawal during final directory lookup');
      assert.equal(await other.getRepository(Log).countBy({entityId:interrupted.r.requestId,action:'enrollment.execute'}),0);
    });
    assert.equal(decision[0].status,'rejected');
    assert.match(decision[0].reason.message,deny);
    pass('final directory lookup withdrawal rolls back fleet and receipt');
    const ambiguous = scenario();
    await ambiguous.call('prepare',preparer);
    await ambiguous.call('approve',approver);
    await repo(Organization).save({id:ambiguous.r.fleetId,name:'Synthetic unmatched fleet',slug:ambiguous.r.fleetSlug});
    await fresh(other=>assert.rejects(ambiguous.call('inspect',preparer,{},ambiguous.make(other)),deny,
      'unmatched fleet incorrectly presented as approved'));
    await ambiguous.call('revoke',approver);
    assert.equal((await ambiguous.call('inspect',preparer)).status,'revoked');
    pass('unmatched fleet is not reported as approved; the pending request can still be revoked');
    const {r,call,live,binding,make} = scenario();
    for (const change of [{host:'staging.example.test'},{database:'customer'},{type:'other'}]) {
      assert.throws(()=>make({options:{...options,...change}}),deny);
    }
    await assert.rejects(call('prepare',preparer,{token:token(preparer,{authProvider:'local-config'})}),deny);
    const unsigned = new JwtService({secret:randomBytes(32).toString('hex')});
    await assert.rejects(call('prepare',preparer,{token:unsigned.sign({sub:preparer.userId})}),/signature/);
    assert.equal((await call('inspect',preparer)).status,'new');
    assert.equal(await repo(Log).countBy({entityId:r.requestId}),0);
    await assert.rejects(call('execute',preparer),deny);
    await assert.rejects(call('prepare',approver),deny);
    await assert.rejects(call('prepare',preparer,{token:token(preparer,{authAudience:'customer'})}),deny);
    await assert.rejects(call('prepare',preparer,{token:token(preparer,{sid:randomUUID()})}),deny);
    await assert.rejects(call('prepare',preparer,{confirmation:'0'.repeat(64)}),deny);
    await assert.rejects(call('prepare',preparer,{origin:'https://production.example.test'}),deny);
    assert.equal((await call('prepare',preparer)).status,'prepared');
    await assert.rejects(call('approve',preparer),deny);
    await assert.rejects(call('execute',preparer),deny);
    assert.equal((await call('approve',approver)).status,'approved');
    await assert.rejects(call('approve',approver),deny);
    pass('dry inspection, enforced order, signed Staff audience, distinct approval and exact confirmation');
    for (const who of [preparer,approver]) {
      const allowed = live.eligible;
      live.eligible = allowed.filter(id => id !== who.externalId);
      await assert.rejects(call('execute',preparer),deny);
      live.eligible = allowed;
      await repo(Session).update(who.sessionId,{revokedAt:new Date()});
      await assert.rejects(call('execute',preparer),deny);
      await repo(Session).update(who.sessionId,{revokedAt:null});
    }
    for (const change of [{verified:false},{active:false},{owner:{...r.owner,id:'user_synthetic_other'}},
      {owner:{...r.owner,organizationId:'org_synthetic_changed'}},{orderHash:'0'.repeat(64)},{realm:'production'}]) {
      const original = {...binding};
      Object.assign(binding,change);
      await assert.rejects(call('execute',preparer),deny);
      Object.assign(binding,original);
    }
    const revoked = scenario();
    await repo(Membership).update(approver.membershipId,{role:'VIEWER',roles:['VIEWER']});
    await assert.rejects(call('execute',preparer),deny);
    await repo(Membership).update(approver.membershipId,{role:'OWNER',roles:['OWNER']});
    await revoked.call('prepare',preparer);
    await revoked.call('approve',approver);
    await revoked.call('revoke',approver);
    await assert.rejects(revoked.call('execute',preparer),deny);
    assert.equal((await revoked.call('inspect',preparer)).status,'revoked');
    pass('live eligibility and logout of either actor, changed owner/org/order, revoked approval');
    checkDb(`CREATE FUNCTION force_audit_error() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action=current_setting('rehearsal.omit',true) THEN RETURN NULL; END IF;
      IF NEW.action='support_customer.rename' AND current_setting('rehearsal.fail', true)='delay'
        THEN PERFORM pg_sleep(2); END IF;
      IF NEW.action IN ('enrollment.execute','support_customer.rename') AND
        current_setting('rehearsal.fail', true) = 'yes' THEN RAISE EXCEPTION 'fixture audit unavailable'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER audit_outage BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION force_audit_error();`);
    const brokenAudit = make({options, transaction:work=>db.transaction(async manager => {
      await manager.query("SET LOCAL rehearsal.fail = 'yes'");
      return work(manager);
    })});
    await assert.rejects(call('execute',preparer,{},brokenAudit),/fixture audit unavailable/);
    assert.equal(await repo(Organization).countBy({id:r.fleetId}),0);
    assert.equal(await repo(User).countBy({externalId:r.owner.id}),0);
    assert.equal(await repo(Membership).countBy({organizationId:r.fleetId}),0);
    const race = await Promise.allSettled([call('execute',preparer),call('execute',preparer)]);
    assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
    assert.match(race.find(x=>x.status==='rejected').reason.message,deny);
    const result = race.find(x=>x.status==='fulfilled').value;
    assert.equal(result.status,'applied');
    await assert.rejects(call('execute',preparer),deny);
    await fresh(async other=>{
      const state = await call('inspect',preparer,{},make(other));
      assert.equal(state.receipt,result.receipt);
      assert.equal(state.status,'applied');
      const events = await other.getRepository(Log).findBy({entityId:r.requestId});
      assert.equal(events.length,3);
      assert.equal(events.find(e=>e.id===result.receipt).newValue.approvedBy,approver.userId);
      assert.equal(await other.getRepository(Membership).countBy({organizationId:r.fleetId,role:'OWNER'}),1);
    });
    pass('audit failure rolls back all writes; concurrent execution has one winner; exact fresh-connection receipt and OWNER');
    const duplicateOrder = scenario({orderRef:r.orderRef});
    await assert.rejects(duplicateOrder.call('prepare',preparer),deny);
    for (const k of ['email','id','organizationId']) {
      const other = scenario();
      const conflict = scenario({owner:{...other.r.owner,[k]:r.owner[k]}});
      await assert.rejects(conflict.call('prepare',preparer),deny);
    }
    const owner = await repo(User).findOneByOrFail({externalId:r.owner.id});
    await repo(User).update(owner.id,{isActive:false});
    await fresh(other=>assert.rejects(call('inspect',approver,{},make(other)),deny));
    await repo(User).update(owner.id,{isActive:true});
    pass('conflicting order, email and external bindings denied; fresh recovery inspection rejects altered owner');
    const start = {confirmed:true,body:{reason:'Rehearse five scoped corrections locally'}};
    await assert.rejects(call('start',approver,start),deny);
    await assert.rejects(call('start',staff,{...start,organizationId:operatorOrg}),deny);
    await assert.rejects(call('start',staff,{...start,confirmed:false}),deny);
    const started = await call('start',staff,start);
    const otherReview = scenario({fleetId:r.fleetId,fleetSlug:r.fleetSlug,owner:r.owner});
    await assert.rejects(otherReview.call('start',staff,start),deny);
    const access = {sessionId:started.id,capabilityToken:started.capabilityToken};
    const use = (action,extra={},handler) => call(action,staff,{...access,...extra},handler);
    assert.equal(started.expiresAt.getTime(),r.closes);
    assert.equal((await repo(Support).findOneByOrFail({id:started.id})).expiresAt.getTime(),r.closes);
    await assert.rejects(call('start',staff,start),deny);
    await assert.rejects(use('readOrganizationProfile',{capabilityToken:'x'.repeat(43)}),/capability/);
    await assert.rejects(use('readOrganizationProfile',{organizationId:randomUUID()}),deny);
    const secondLogin = await repo(Session).save({userId:staff.userId,organizationId:operatorOrg,
      email:'staff@example.test',authProvider:'workos',providerSessionId:'session_'+randomUUID(),roles:['OWNER']});
    await assert.rejects(use('readOrganizationProfile',{token:token(staff,{sid:secondLogin.id})}),deny);
    await assert.rejects(use('readOrganizationProfile',{token:token(staff,{authAudience:'customer'})}),deny);
    await assert.rejects(use('readOrganizationProfile',{origin:'https://other.example.test'}),deny);
    for (const setting of ['enabled','revision','candidateHash','realm','staffExternalId','staffSession','operatorOrg',
      'reviewedDigest','environment','apiOrigin','origin','fleetId','mode']) {
      const prior = live[setting];
      live[setting] = undefined;
      await assert.rejects(use('readOrganizationProfile'),deny);
      live[setting] = prior;
    }
    for (const action of ['suspend','createOwner','billing','downloadProof','get','constructor','__proto__']) {
      await assert.rejects(use(action,{confirmed:true}),deny);
    }
    await repo(Membership).update(staff.membershipId,{roles:[]});
    await assert.rejects(use('readOrganizationProfile'),/authority|membership/);
    await repo(Membership).update(staff.membershipId,{roles:['OWNER']});
    await repo(Membership).update(staff.membershipId,{role:'VIEWER',roles:['VIEWER']});
    await assert.rejects(use('readOrganizationProfile'),deny);
    await repo(Membership).update(staff.membershipId,{role:'OWNER',roles:['OWNER']});
    await repo(Session).update(staff.sessionId,{revokedAt:new Date()});
    await assert.rejects(use('readOrganizationProfile'),deny);
    await repo(Session).update(staff.sessionId,{revokedAt:null});
    assert.equal((await use('readOrganizationProfile')).supportSession.id,started.id);
    pass('pinned Staff grant, login, expiry clamp, all runtime switches, target, membership, logout and denied surfaces');
    const {customer,vehicle,driver,route,exception,job} = await seedOperations(r);
    const rename = {confirmed:true,recordId:customer.id,body:{expectedName:customer.name,name:'Updated customer'}};
    for (const action of ['checkAvailability','readRecentJobs','readRecentCustomers','readRecentRoutes',
      'readRecentDrivers','readRecentVehicles','readUnresolvedExceptions','readActivity']) {
      const page = await use(action);
      assert.equal(page.supportSession.id,started.id,action);
      assert.ok(!JSON.stringify(page).includes(access.capabilityToken),action);
    }
    assert.equal((await use('readCustomerContact',{recordId:customer.id})).customer.id,customer.id);
    assert.equal((await use('readRouteDetail',{recordId:route.id})).route.id,route.id);
    pass('all bounded list, contact, route, activity and availability reads use the pinned grant');
    await assert.rejects(use('renameCustomer',{...rename,confirmed:false}),deny);
    await assert.rejects(use('renameCustomer',rename,brokenAudit),/fixture audit unavailable/);
    assert.equal((await repo(Customer).findOneByOrFail({id:customer.id})).name,customer.name);
    await use('renameCustomer',rename);
    await assert.rejects(use('renameCustomer',rename),/changed|current|stale|match/i);
    await use('correctCustomerContact',{confirmed:true,recordId:customer.id,
      body:{expectedEmail:customer.email,expectedPhone:customer.phone,email:'after@example.test',phone:'555-0132'}});
    await use('renameJobCustomer',{confirmed:true,recordId:job.id,
      body:{expectedCustomerName:job.customerName,expectedRevision:job.revision,customerName:'Updated job'}});
    await use('acknowledgeException',{confirmed:true,recordId:exception.id,body:{expectedRevision:exception.revision}});
    await use('assignInitialRouteDriver',{confirmed:true,recordId:route.id,
      body:{driverId:driver.id,expectedUpdatedAt:route.updatedAt.toISOString()}});
    await fresh(async other=>{
      const get = (entity,id) => other.getRepository(entity).findOneByOrFail({id});
      const actual = await get(Customer,customer.id);
      assert.equal(actual.name,'Updated customer');
      assert.equal(actual.email,'after@example.test');
      assert.equal(actual.phone,'555-0132');
      assert.equal((await get(Job,job.id)).customerName,'Updated job');
      assert.equal((await get(DispatchException,exception.id)).status,'ACKNOWLEDGED');
      assert.equal((await get(Route,route.id)).driverId,driver.id);
      const logs = await other.getRepository(Log).findBy({organizationId:r.fleetId});
      assert.ok(!JSON.stringify(logs).includes(access.capabilityToken));
      for (const action of ['support_customer.rename','support_customer.correct_contact','support_job.correct_customer_name',
        'support_route.assign_initial_driver','support_exception.acknowledge']) {
        const rows = logs.filter(row=>row.action===action);
        assert.equal(rows.length,1);
        assert.equal(rows[0].actorId,staff.userId);
        assert.equal(rows[0].newValue.supportSessionId,access.sessionId);
      }
    });
    pass('all five actions and matching audits persisted on fresh connection; stale/unaudited corrections rolled back');
    await repo(Access).save({organizationId:r.fleetId,status:'suspended',version:1});
    await assert.rejects(use('readOrganizationProfile'),/suspended|changed|expired|unavailable/i);
    await repo(Access).update(r.fleetId,{status:'active',version:2});
    await assert.rejects(use('readOrganizationProfile'),/suspended|changed|expired|unavailable/i);
    await use('end');
    assert.equal(await repo(Log).countBy({entityId:access.sessionId,action:'support_session.end'}),1);
    await assert.rejects(use('readOrganizationProfile'),/expired/i);
    await assert.rejects(call('start',staff,start),deny);
    pass('suspension, no revival following reactivation, audited exit and no extension');
    async function enrolled(changes={}) {
      const next = scenario(changes);
      await next.call('prepare',preparer);
      await next.call('approve',approver);
      await next.call('execute',preparer);
      return next;
    }
    const closed = await enrolled();
    const early = await closed.call('start',staff,start);
    const earlyAccess = {sessionId:early.id,capabilityToken:early.capabilityToken};
    await closed.call('readOrganizationProfile',staff,earlyAccess);
    await closed.call('end',staff,earlyAccess);
    await fresh(other=>assert.rejects(closed.call('readOrganizationProfile',staff,earlyAccess,closed.make(other)),/expired/i));
    pass('explicit exit invalidates an otherwise live grant on fresh readback');
    const short = await enrolled({closes:Date.now()+1800});
    const shortGrant = await short.call('start',staff,start);
    const shortAccess = {sessionId:shortGrant.id,capabilityToken:shortGrant.capabilityToken};
    await short.call('readOrganizationProfile',staff,shortAccess);
    const expiring = scenario({closes:short.r.closes});
    await expiring.call('prepare',preparer);
    await expiring.call('approve',approver);
    const expiredCustomer = await repo(Customer).save({organizationId:short.r.fleetId,name:'Before expiry'});
    const lateAudit = short.make({options,transaction:work=>db.transaction(async manager=>{
      await manager.query("SET LOCAL rehearsal.fail = 'delay'");
      return work(manager);
    })});
    const beforeDelay = performance.now();
    await assert.rejects(short.call('renameCustomer',staff,{...shortAccess,confirmed:true,
      recordId:expiredCustomer.id,body:{expectedName:'Before expiry',name:'Must roll back'}},lateAudit),deny);
    assert.ok(performance.now()-beforeDelay >= 1900,'Expected to reach the delayed audit trigger');
    assert.equal((await repo(Customer).findOneByOrFail({id:expiredCustomer.id})).name,'Before expiry');
    assert.equal(await repo(Log).countBy({entityId:expiredCustomer.id,action:'support_customer.rename'}),0);
    pass('approval window closed during audit: correction and audit rolled back together');
    await assert.rejects(short.call('readOrganizationProfile',staff,shortAccess),deny);
    await assert.rejects(short.call('renameCustomer',staff,{...shortAccess,...rename}),deny);
    await assert.rejects(expiring.call('execute',preparer),deny);
    assert.equal(await repo(Organization).countBy({id:expiring.r.fleetId}),0);
    pass('real clock expiry denies previously working Staff access, mutation and approved but unconsumed enrollment');
    // Independent postconditions: an error alone is insufficient if a change committed.
    const unexpected = [];
    async function mustRefuse(label,operation) {
      try { await operation; unexpected.push(label); }
      catch (error) { assert.match(error.message,deny,label); }
    }
    const omit = (test,action) => test.make({options,transaction:work=>db.transaction(async manager=>{
      await manager.query("SELECT set_config('rehearsal.omit',$1,true)",[action]);
      return work(manager);
    })});
    const lost = scenario();
    await lost.call('prepare',preparer);
    await lost.call('approve',approver);
    await mustRefuse('missing execution audit',lost.call('execute',preparer,{},omit(lost,'enrollment.execute')));
    if (await repo(Organization).countBy({id:lost.r.fleetId})) unexpected.push('fleet survived missing receipt');
    const drift = await enrolled();
    const driftOwner = await repo(User).findOneByOrFail({externalId:drift.r.owner.id});
    await repo(User).update(driftOwner.id,{isActive:false});
    await mustRefuse('Staff after owner drift',drift.call('start',staff,start));
    const stale = await enrolled();
    stale.binding.active = false;
    await mustRefuse('fresh recovery with stale directory',stale.call('inspect',approver));
    await mustRefuse('Staff after directory withdrawal',stale.call('start',staff,start));
    const unbound = await enrolled();
    await mustRefuse('missing grant audit',unbound.call('start',staff,start,omit(unbound,'rehearsal.staff_bound')));
    if (await repo(Support).countBy({targetOrganizationId:unbound.r.fleetId})) unexpected.push('orphan grant');
    const active = await enrolled();
    const twoStarts = await Promise.allSettled([active.call('start',staff,start),active.call('start',staff,start)]);
    assert.equal(twoStarts.filter(x=>x.status==='fulfilled').length,1);
    assert.match(twoStarts.find(x=>x.status==='rejected').reason.message,deny);
    const winner = twoStarts.find(x=>x.status==='fulfilled').value;
    const activeAccess = {sessionId:winner.id,capabilityToken:winner.capabilityToken};
    const testCustomer = await repo(Customer).save({organizationId:active.r.fleetId,name:'Before'});
    await mustRefuse('missing read audit',active.call('readOrganizationProfile',staff,activeAccess,
      omit(active,'support_session.read_organization_profile')));
    await mustRefuse('missing correction audit',active.call('renameCustomer',staff,{...activeAccess,confirmed:true,
      recordId:testCustomer.id,body:{expectedName:'Before',name:'After'}},omit(active,'support_customer.rename')));
    assert.equal((await repo(Customer).findOneByOrFail({id:testCustomer.id})).name,'Before');
    active.binding.verified = false;
    await mustRefuse('changed directory during access',active.call('readOrganizationProfile',staff,activeAccess));
    await mustRefuse('missing exit audit',active.call('end',staff,activeAccess,omit(active,'support_session.end')));
    await active.call('end',staff,activeAccess);
    await active.call('end',staff,activeAccess);
    assert.equal(await repo(Log).countBy({entityId:winner.id,action:'support_session.end'}),1);
    pass('concurrent starts issue one grant; verified read, correction and idempotent exit audits');

    const original = await enrolled();
    const originalCustomer = await repo(Customer).save({organizationId:original.r.fleetId,name:'Original'});
    const expiringApproval = scenario();
    await expiringApproval.call('prepare',preparer);
    await expiringApproval.call('approve',approver,{token:token(approver,{},2)});
    const shortToken = token(staff,{},2);
    const opening = await original.call('start',staff,{...start,token:shortToken});
    assert.equal(opening.expiresAt.getTime(),signer.verify(shortToken).exp*1000);
    const slow = original.make({options,transaction:work=>db.transaction(async manager=>{
      await manager.query("SET LOCAL rehearsal.fail = 'delay'");
      return work(manager);
    })});
    const before = performance.now();
    await mustRefuse('renewed JWT beyond original grant',original.call('renameCustomer',staff,{
      sessionId:opening.id,capabilityToken:opening.capabilityToken,confirmed:true,recordId:originalCustomer.id,
      body:{expectedName:'Original',name:'After deadline'}},slow));
    assert.ok(performance.now()-before>=1900,'correction did not reach audit');
    if ((await repo(Customer).findOneByOrFail({id:originalCustomer.id})).name!=='Original') unexpected.push('late change committed');
    if (await repo(Log).countBy({entityId:originalCustomer.id})) unexpected.push('late audit committed');
    await mustRefuse('expired decision presented as approved',expiringApproval.call('inspect',preparer));
    await assert.rejects(expiringApproval.call('execute',preparer),deny);
    for (const label of unexpected) console.error('FAILED postcondition:',label);
    assert.deepEqual(unexpected,[]);
    pass('missing receipts and grants roll back; changed owner or directory blocks recovery and Staff');
    pass('expired approval and refreshed JWT cannot extend prior deadlines during a write');
    const last = await enrolled();
    const grant = await last.call('start',staff,start);
    const lastAccess = {sessionId:grant.id,capabilityToken:grant.capabilityToken};
    await last.call('readOrganizationProfile',staff,lastAccess);
    await repo(Revocation).save({kind:'session',subjectId:staff.providerSessionId,eventId:randomUUID(),occurredAt:new Date()});
    await assert.rejects(last.call('readOrganizationProfile',staff,lastAccess),/Provider session/);
    pass('provider revocation blocks existing capability');
    console.log('Synthetic local revision',sha,'source fingerprint',candidateHash);
  } finally { await db.destroy(); }
}

try {
  await withFirstOwnerDatabase(run);
} catch (error) {
  // Never include SQL, bound parameters, actor tokens or driver connection options.
  console.error(error.name, error.code || '', String(error.message).replace(/[a-zA-Z0-9_-]{32,}/g,'[redacted]').slice(0,200),
    error.stack?.split('\n').filter(line=>line.includes('protected-rehearsal/')).slice(-4));
  process.exitCode = 1;
}
