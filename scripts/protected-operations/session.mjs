import {randomUUID} from 'node:crypto';
import {authorizeRuntime, review, roles} from './policy.mjs';
import {operations, exact} from './actions.mjs';
import {reviewDigest, requirePin} from './integrity.mjs';
import {enrollment} from './enrollment.mjs';
import {support, checkActor} from './support.mjs';
import {FinanceBindingService, guardedDispatch} from './services.mjs';

// These dependencies are constructed exclusively on the server. Never accept
// environment, role, manifest, database, directory responses or clocks via stdin.
export async function openSession({db, verifier, workos, env, manifest, target, stripe}, credentials) {
  const r = review(manifest), role = env.TROVAN_OPERATIONS_ROLE;
  requirePin(roles.includes(role));
  const actor = r[role], digest = reviewDigest(r);
  exact(credentials,'token totp digest');
  requirePin(credentials.digest === digest && typeof credentials.token === 'string' &&
    credentials.token.length <= 4096 && typeof credentials.totp === 'string' && /^\d{6}$/.test(credentials.totp));
  const claims = verifier.verify(credentials.token,{ algorithms:['HS256'] });
  requirePin(claims.sub === actor.userId && claims.sid === actor.sessionId &&
    claims.organizationId === r.operatorOrg && claims.membershipId === actor.membershipId &&
    claims.authProvider === 'workos' && claims.authAudience === 'staff' &&
    claims.email === actor.email && claims.role === actor.membershipRole &&
    claims.roles?.length === 1 && claims.roles[0] === actor.membershipRole &&
    Number.isSafeInteger(claims.exp) && Number.isSafeInteger(claims.iat) &&
    claims.iat * 1000 <= Date.now() && claims.exp > claims.iat);
  const login = {identity:{role}, expires:Math.min(r.closes, claims.exp*1000, Date.now()+5*60000)};
  // A new MFA verification of the same JWT cannot consume an old preview.
  const proofId = randomUUID();
  const remote = pin => ({userId:pin.externalId,organizationId:r.workosOrg,sessionId:pin.providerSessionId,
    expiresAtMs:login.expires,
    email:pin.email,factorId:pin.factorId});
  const runtime = now => {
    requirePin(env.TROVAN_OPERATIONS_ROLE === role && now < login.expires);
    return authorizeRuntime(r,env,now,role);
  };
  const deadline = () => ({at:login.expires, limit(at) {
    requirePin(Number.isSafeInteger(at) && at > Date.now());
    this.at = Math.min(this.at, at);
  }});
  async function clock(manager,limit) {
    const now = await target(manager,r);
    requirePin(now < limit.at && Date.now() < limit.at);
    runtime(Date.now());
    return runtime(now);
  }
  async function guard(manager,pins,limit) {
    const live = await clock(manager,limit);
    for (const pin of pins) {
      await checkActor(manager,r.operatorOrg,pin,live);
      const [row] = await manager.query(`SELECT u.id FROM app_users u
        JOIN auth_sessions s ON s.user_id=u.id JOIN organizations o ON o.id=s.organization_id
        WHERE u.id=$1 AND s.id=$2 AND lower(u.email)=$3 AND lower(s.email)=$3
        AND o.settings->'identity'->>'workosOrganizationId'=$4`,
      [pin.userId,pin.sessionId,pin.email,r.workosOrg]);
      requirePin(row?.id === pin.userId);
    }
  }
  async function provider(pins,limit,owner=true) {
    const checks = pins.map(async pin=>{
      const proof = await workos.checkStaff({...remote(pin),expiresAtMs:limit.at});
      requirePin(proof.factorId === pin.factorId);
      limit.limit(proof.expiresAt.getTime());
    });
    if (owner) checks.push(workos.verifyOwner({userId:r.owner.id,
      organizationId:r.owner.organizationId,email:r.owner.email,expiresAtMs:limit.at}));
    await Promise.all(checks);
  }
  async function lock(manager,decision) {
    await manager.query("SET LOCAL lock_timeout = '5s'");
    await manager.query("SET LOCAL statement_timeout = '15s'");
    if (decision) await manager.query(
      'LOCK TABLE organizations, app_users, organization_memberships, organization_service_access, audit_logs IN SHARE ROW EXCLUSIVE MODE');
    await manager.query('LOCK TABLE workos_revocations IN SHARE MODE');
    await manager.query('SELECT id FROM organizations WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[r.operatorOrg,r.fleetId]);
  }
  // Deny invalid local subjects before initiating even a TOTP challenge.
  runtime(Date.now());
  await db.transaction(async manager=>{
    await lock(manager,false);
    await guard(manager,[actor],deadline());
  });
  const proof = await workos.verifyStaff({...remote(actor),totp:credentials.totp});
  requirePin(proof.factorId === actor.factorId);
  login.expires = Math.min(login.expires,proof.expiresAt.getTime());
  runtime(Date.now());

  async function invoke(op) {
    const {action,expectedReceipt} = op;
    const decision = ['prepare','approve','execute','revoke','reviewWithdrawal','inspect'].includes(action);
    requirePin(decision ? (role === 'preparer' || role === 'approver') : role === 'staff');
    const pins = ['approve','execute','inspect'].includes(action) ? [r.preparer,r.approver] : [actor];
    const limit = deadline(), owner = !['end','revoke','reviewWithdrawal'].includes(action);
    await provider(pins,limit,owner);
    return db.transaction(async manager=>{
      await lock(manager,decision && !['inspect','reviewWithdrawal'].includes(action));
      await guard(manager,pins,limit);
      const result = decision ? await enrollment(manager,r,actor,action,digest,limit,expectedReceipt)
        : action === 'verifyOperator' ? {verified:true}
          : await support(manager,r,digest,guardedDispatch(db),{...op,deadline:limit},enrollment);
      // Roll back even after the write if approval, directory or time changed.
      const before = limit.at;
      await provider(pins,limit,owner);
      requirePin(limit.at === before);
      await guard(manager,pins,limit);
      await clock(manager,limit);
      return result;
    });
  }
  const operate = operations(r,invoke);
  async function bind(data) {
    exact(data,'action digest input');
    requirePin(data.digest === digest && data.input?.organizationId === r.fleetId &&
      data.input.documentSha256 === r.orderHash && ['preview','confirm','inspect'].includes(data.action));
    const limit = deadline();
    await provider([actor],limit);
    const finance = new FinanceBindingService(db,{get:key=>env[key]},stripe);
    return finance.run(data.action,data.input,async manager=>{
      await lock(manager,false);
      await guard(manager,[actor],limit);
      const [owner] = await manager.query(`SELECT u.id FROM app_users u JOIN organizations o ON o.id=$1
        WHERE u.id=$2 AND u.external_id=$3 AND u.email=$4 AND o.slug=$5 AND
        o.settings->'identity'->>'workosOrganizationId'=$6 AND NOT EXISTS (
          SELECT 1 FROM workos_revocations WHERE kind='user' AND subject_id=$3) FOR SHARE OF u`,
      [r.fleetId,data.input.ownerUserId,r.owner.id,r.owner.email,r.fleetSlug,r.owner.organizationId]);
      requirePin(owner?.id === data.input.ownerUserId);
      return {userId:actor.userId,authSessionId:actor.sessionId,proofId};
    },async manager=>{
      await provider([actor],limit);
      await guard(manager,[actor],limit);
    },manager=>clock(manager,limit));
  }
  let busy = false;
  return {
    get expires(){ return login.expires; },
    async request(message) {
      runtime(Date.now());
      requirePin(!busy && !login.ended);
      busy = true;
      try {
        const data = structuredClone(message);
        return role === 'finance' ? await bind(data) : await operate(login,data);
      } finally { busy = false; }
    },
    async close() {
      requirePin(!busy);
      if (login.grant && Date.now() < login.expires) await operate(login,{action:'end',digest});
      login.ended = true;
    },
  };
}
