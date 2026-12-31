// This file runs only under the loopback Docker fixture. It is not imported
// by the protected process. Reject network traffic outside the mock contracts.
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {settings,target as protectedTarget} from '../protected-operations/command.mjs';
import {reviewDigest} from '../protected-operations/integrity.mjs';
import {openSession} from '../protected-operations/session.mjs';
import {DataSource,entities,ProtectedWorkos,financeOrderDigest,PilotContractEvent,Subscription}
  from '../protected-operations/services.mjs';

function directory(r,state) {
  const page = entry=>({object:'list',data:[entry],list_metadata:{before:null,after:null}});
  const pins = [r.preparer,r.approver,r.staff,r.finance,{externalId:r.owner.id,email:r.owner.email}];
  return async (url,options)=>{
    const {origin,pathname,searchParams} = new URL(url);
    assert.equal(origin,'https://api.workos.com');
    const parts = pathname.split('/');
    if (parts[1] === 'auth') {
      const challenge = {object:'authentication_challenge',id:'auth_challenge_mock',
        authentication_factor_id:state.factor};
      if (parts[2] === 'factors') {
        state.factor = parts[3];
        return Response.json({...challenge,authentication_factor_id:parts[3]});
      }
      state.challenges++;
      return Response.json({challenge,valid:JSON.parse(options.body).code === '123456'});
    }
    const id = searchParams.get('user_id') || parts[3], pin = pins.find(p=>p.externalId === id);
    const owner = id === r.owner.id;
    assert.equal(options.headers.Authorization,owner?'Bearer sk_test_customer':'Bearer sk_test_operators');
    if (parts[2] === 'organization_memberships') {
      const org = owner ? r.owner.organizationId : r.workosOrg;
      assert.equal(searchParams.get('organization_id'),org);
      return Response.json(page({object:'organization_membership',user_id:id,organization_id:org,
        status:state.removed === id ? 'inactive' : 'active'}));
    }
    if (parts[4] === 'sessions') return Response.json(page({object:'session',user_id:id,
      organization_id:r.workosOrg,id:pin.providerSessionId,ended_at:null,status:'active',
      expires_at:new Date(r.closes+60000).toISOString(),auth_method:'password'}));
    if (parts[4] === 'auth_factors') return Response.json(page({object:'authentication_factor',user_id:id,
      type:'totp',id:state.reset === id ? 'auth_factor_replaced' : pin.factorId}));
    return Response.json({object:'user',id,email:pin.email,email_verified:!owner || !state.unverified});
  };
}

export async function protectedFlow({options,seedOperations,signer,pass,sha,candidateHash}) {
  assert.equal(options.host,'127.0.0.1');
  assert.match(options.database,/^trovan6_audit_fleet_[a-f0-9]{10}$/);
  assert.equal(process.env.NODE_ENV,'test');
  const connection = ()=>new DataSource({...options,entities}).initialize();
  const db = await connection(), original = globalThis.fetch;
  try {
    const repo = name=>db.getRepository(name);
    const workosOrg = 'org_operators';
    const org = await repo('Organization').save({name:'Operator desk',slug:randomUUID(),
      settings:{identity:{workosOrganizationId:workosOrg}}});
    async function pin(name) {
      const email = 'op-'+name+'@example.test', externalId = 'user_op_'+name;
      const u = await repo('AppUser').save({externalId,email,displayName:name,authProvider:'workos'});
      const m = await repo('OrganizationMembership').save({organizationId:org.id,userId:u.id,role:'ADMIN',roles:['ADMIN']});
      const s = await repo('AuthSession').save({email,userId:u.id,organizationId:org.id,authProvider:'workos',
        providerSessionId:'session_'+randomUUID(),roles:['ADMIN']});
      return {externalId,email,userId:u.id,membershipId:m.id,membershipRole:m.role,sessionId:s.id,
        providerSessionId:s.providerSessionId,factorId:'auth_factor_'+name};
    }
    const now = Date.now(), r = {
      mode:'protected-operations',environment:'staging',realm:'workos-staging',revision:sha,candidateHash,
      database:'synthetic_staging',databaseHost:'postgres.example.test',databaseRole:'restricted',
      staffClient:'client_staff',customerClient:'client_customer',operatorOrg:org.id,workosOrg,
      fleetId:randomUUID(),fleetSlug:'synthetic-approved',fleetName:'Synthetic transport',serviceTimezone:'America/Denver',
      requestId:randomUUID(),orderRef:'approved-order',orderHash:randomBytes(32).toString('hex'),
      owner:{id:'user_first_owner',organizationId:'org_fleet',email:'owner-new@example.test',emailVerified:true},
      recoveryOwner:'user_review',preparer:await pin('prepare'),approver:await pin('approve'),
      staff:await pin('staff'),finance:await pin('finance'),opens:now-1000,closes:now+600000,
    };
    const digest = reviewDigest(r), state = {challenges:0};
    globalThis.fetch = directory(r,state);
    const env = {
      NODE_ENV:'staging',AUTH_PROVIDER:'workos',TROVAN_PROTECTED_WORKOS_ENABLED:'1',
      TROVAN_PROTECTED_OPERATIONS:'staging-only',TROVAN_SUPPORT_WRITES_ENABLED:'false',
      SELF_SERVE_BILLING_ENABLED:'false',TROVAN_OPERATOR_ORGANIZATION_ID:r.operatorOrg,
      STAFF_WORKOS_CLIENT_ID:r.staffClient,WORKOS_CLIENT_ID:r.customerClient,
      STAFF_WORKOS_API_KEY:'sk_test_operators',WORKOS_API_KEY:'sk_test_customer',
      TROVAN_OPERATIONS_REVIEW_SHA256:digest,TROVAN_OPERATIONS_REVIEW:JSON.stringify(r),
      TROVAN_OPERATIONS_REVISION:sha,TROVAN_OPERATIONS_CANDIDATE_SHA256:candidateHash,
      TROVAN_OPERATIONS_ORDER_SHA256:r.orderHash,TROVAN_OPERATIONS_DATABASE_PASSWORD:randomBytes(20).toString('hex'),
      JWT_SECRET:randomBytes(32).toString('hex'),
      TROVAN_OPERATOR_WORKOS_USER_IDS:[r.preparer,r.approver,r.staff,r.finance].map(p=>p.externalId).join(','),
    };
    const target = async manager=>{
      const [row] = await manager.query('SELECT current_database() AS db,clock_timestamp() AS now');
      assert.equal(row.db,options.database);
      return row.now.getTime();
    };
    await assert.rejects(db.transaction(manager=>protectedTarget(manager,r)));
    const open = (role,{claims={},totp='123456',extra={},stripe,connection=db,review=r}={})=>{
      const actor = review[role], digest = reviewDigest(review);
      const config = {...env,TROVAN_OPERATIONS_ROLE:role,TROVAN_OPERATIONS_REVIEW_SHA256:digest,
        TROVAN_OPERATIONS_REVIEW:JSON.stringify(review),TROVAN_OPERATIONS_ORDER_SHA256:review.orderHash,...extra};
      const token = signer.sign({sub:actor.userId,sid:actor.sessionId,email:actor.email,
        membershipId:actor.membershipId,organizationId:org.id,authProvider:'workos',authAudience:'staff',
        role:actor.membershipRole,roles:[actor.membershipRole],...claims},{expiresIn:'10m'});
      return openSession({db:connection,verifier:signer,workos:new ProtectedWorkos({get:key=>config[key]}),
        env:config,manifest:settings(config),target,stripe},{token,totp,digest});
    };
    for (const claims of [{authAudience:'customer'},{membershipId:randomUUID()},{sid:r.finance.sessionId},
      {sub:r.preparer.userId},{email:r.approver.email}]) await assert.rejects(open('staff',{claims}));
    assert.equal(state.challenges,0);
    await assert.rejects(open('preparer',{totp:'123455'}));
    assert.equal(state.challenges,1);
    const withdrawal = {...r,requestId:randomUUID(),orderRef:'withdrawal-only',
      orderHash:randomBytes(32).toString('hex'),fleetId:randomUUID(),fleetSlug:'synthetic-withdrawal'};
    const withdrawalDigest = reviewDigest(withdrawal);
    const first = await open('preparer',{review:withdrawal});
    await first.request({action:'review'});
    const prepared = await first.request({action:'prepare',digest:withdrawalDigest,confirmed:true,expectedReceipt:null});
    await first.close();
    state.removed = r.preparer.externalId;
    state.unverified = true;
    const limited = await open('approver',{review:withdrawal});
    await assert.rejects(limited.request({action:'review'}));
    await limited.close();
    const remaining = await open('approver',{review:withdrawal});
    const cancel = {action:'reviewWithdrawal',digest:withdrawalDigest};
    assert.deepEqual(await remaining.request(cancel),{decisionReceipt:prepared.receipt});
    const cancelled = await remaining.request({action:'revoke',digest:withdrawalDigest,
      confirmed:true,expectedReceipt:prepared.receipt});
    assert.equal(cancelled.status,'revoked');
    await assert.rejects(remaining.request(cancel));
    await remaining.close();
    state.removed = null;
    state.unverified = false;
    assert.equal(await repo('Organization').countBy({id:withdrawal.fleetId}),0);
    assert.equal(await repo('AuditLog').countBy({entityId:withdrawal.requestId,
      actorId:r.approver.userId,action:'enrollment.revoke'}),1);
    pass('protected withdrawal: remaining operator can cancel without owner data or peer authority; no fleet created');

    const p = await open('preparer'), a = await open('approver');
    const decide = async (session,action)=>{
      const info = await session.request({action:'review'});
      return session.request({action,digest,confirmed:true,expectedReceipt:info.decisionReceipt});
    };
    await assert.rejects(decide(a,'prepare'));
    assert.equal((await decide(p,'prepare')).status,'prepared');
    await assert.rejects(decide(p,'approve'));
    state.removed = r.preparer.externalId;
    await assert.rejects(decide(a,'approve'));
    state.removed = null;
    assert.equal((await decide(a,'approve')).status,'approved');
    state.reset = r.approver.externalId;
    await assert.rejects(decide(p,'execute'));
    state.reset = null;
    state.unverified = true;
    await assert.rejects(decide(p,'execute'));
    state.unverified = false;
    assert.equal(await repo('Organization').countBy({id:r.fleetId}),0);
    const applied = await decide(p,'execute');
    assert.equal(applied.status,'applied');
    await assert.rejects(decide(p,'execute'));
    assert.equal((await a.request({action:'review'})).receipt,applied.receipt);
    assert.equal(await repo('AuditLog').countBy({entityId:r.requestId,source:'protected_operations'}),3);
    const owner = await repo('AppUser').findOneByOrFail({externalId:r.owner.id});
    pass('protected adapter: signed Staff scope + simulated WorkOS TOTP, peer reset/removal and owner verification; one enrollment');

    const s = await open('staff');
    const launch = {action:'start',digest,confirmed:true,reason:'Review protected synthetic corrections'};
    await assert.rejects(s.request(launch));
    await assert.rejects(decide(s,'approve'));
    assert.equal((await s.request({action:'review'})).fleet,r.fleetSlug);
    const start = await s.request(launch);
    assert.ok(start.expires <= now + 310000 && start.expires < r.closes);
    assert.deepEqual(Object.keys(start),['expires']);
    const {customer,driver,job,route,exception} = await seedOperations(r);
    const edits = [
      ['renameCustomer',customer.id,{expectedName:customer.name,name:'Reviewed business'}],
      ['correctCustomerContact',customer.id,{expectedEmail:customer.email,expectedPhone:customer.phone,
        email:'corrected@example.test',phone:'555-0123'}],
      ['renameJobCustomer',job.id,{expectedCustomerName:job.customerName,expectedRevision:job.revision,
        customerName:'Reviewed label'}],
      ['acknowledgeException',exception.id,{expectedRevision:exception.revision}],
      ['assignInitialRouteDriver',route.id,{driverId:driver.id,expectedUpdatedAt:route.updatedAt.toISOString()}],
    ];
    for (const [correction,recordId,body] of edits) {
      const preview = await s.request({action:'preview',correction,recordId,body,digest});
      const confirm = {action:correction,recordId,confirmed:true,proposalId:preview.id,digest};
      assert.deepEqual(await s.request(confirm),{saved:true});
      await assert.rejects(s.request(confirm));
    }
    state.removed = r.staff.externalId;
    await assert.rejects(s.request({action:'readOrganizationProfile',digest}));
    state.removed = null;
    await s.close();
    await assert.rejects(s.request({action:'readOrganizationProfile',digest}));
    assert.equal((await repo('Customer').findOneByOrFail({id:customer.id})).name,'Reviewed business');
    pass('protected adapter: five scoped proposals, one-use confirmation, membership withdrawal and audited close');

    const contract = await repo(PilotContractEvent).save({organizationId:r.fleetId,kind:'contract',
      effectiveAt:new Date(now-60000),documentReference:r.orderRef,documentSha256:r.orderHash,
      monthlyBaseCents:39900,recurringDiscountCents:0,approvedByUserId:r.finance.userId});
    const input = {requestId:randomUUID(),organizationId:r.fleetId,ownerUserId:owner.id,
      contractEventId:contract.id,documentSha256:r.orderHash,plan:'starter',
      stripeCustomerId:'cus_Synthetic',stripeSubscriptionId:'sub_Synthetic'};
    const extra = {TROVAN_FINANCE_BINDING_ENABLED:'true',TROVAN_REVENUE_TERMS_ENABLED:'true',
      TROVAN_FINANCE_BINDING_ORDER_SHA256:financeOrderDigest(input),
      TROVAN_FINANCE_APPROVER_WORKOS_USER_IDS:r.finance.externalId,STRIPE_SECRET_KEY:'rk_test_synthetic',
      STRIPE_PRICE_LAUNCH:'price_Launch',TROVAN_FINANCE_STRIPE_ACCOUNT_ID:'acct_Synthetic'};
    const unix = Math.floor(now/1000);
    const stripe = {accounts:{retrieve:async()=>({id:extra.TROVAN_FINANCE_STRIPE_ACCOUNT_ID})},
      customers:{retrieve:async id=>({object:'customer',id,livemode:false,discount:null})},
      subscriptions:{retrieve:async id=>({
        id,customer:input.stripeCustomerId,livemode:false,status:'active',currency:'usd',cancel_at_period_end:false,
        cancel_at:null,canceled_at:null,discounts:[],pause_collection:null,pending_update:null,schedule:null,
        items:{has_more:false,data:[{quantity:1,discounts:[],current_period_start:unix-60,current_period_end:unix+2592000,
          price:{id:extra.STRIPE_PRICE_LAUNCH,active:true,livemode:false,type:'recurring',currency:'usd',
            unit_amount:39900,billing_scheme:'per_unit',recurring:{interval:'month',interval_count:1,usage_type:'licensed'}}}]},
      })}};
    await assert.rejects(p.request({action:'preview',input,digest}));
    const f = await open('finance',{extra,stripe});
    await assert.rejects(f.request(launch));
    const preview = await f.request({action:'preview',input,digest});
    assert.equal(preview.status,'preview');
    const confirm = {action:'confirm',input:{...input,confirmation:preview.confirmation},digest};
    const otherProof = await open('finance',{extra,stripe});
    await assert.rejects(otherProof.request(confirm),/Fresh Finance/);
    await otherProof.close();
    state.reset = r.finance.externalId;
    await assert.rejects(f.request(confirm));
    assert.equal(await repo(Subscription).countBy({organizationId:r.fleetId}),0);
    state.reset = null;
    const linked = await f.request(confirm);
    assert.equal(linked.status,'linked');
    assert.equal((await f.request(confirm)).receiptId,linked.receiptId);
    const other = await connection();
    try {
      const reader = await open('finance',{extra,stripe,connection:other});
      const saved = await reader.request({action:'inspect',input,digest});
      assert.equal(saved.receiptId,linked.receiptId);
      assert.equal(await other.getRepository(Subscription).countBy({organizationId:r.fleetId}),1);
      assert.equal(await other.getRepository('AuditLog').countBy({organizationId:r.fleetId,
        action:'subscription.binding_linked',actorId:r.finance.userId}),1);
      await reader.close();
    } finally { await other.destroy(); }
    pass('protected adapter: only Finance links exact signed terms, fresh MFA + database readback finds one binding and receipt');
  } finally {
    globalThis.fetch = original;
    await db.destroy();
  }
}
