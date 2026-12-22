import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDesk } from './desk.mjs';
import { simulatedWorkOS } from './identity.mjs';
import { reviewDigest } from './policy.mjs';

const post = (page, data) => page.evaluate(async body=>{
  const response = await fetch('/operation',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body)});
  return response.status;
},data);
const click = (page,name) => page.getByRole('button',{name,exact:true}).click();
const wait = (page,text) => page.getByText(text,{exact:true}).waitFor();
async function confirm(page, label, check='I verified this owner, order and fleet') {
  await page.getByLabel(check,{exact:true}).check();
  await page.getByRole('button',{name:label,exact:true}).press('Enter');
}

export async function runBrowser({scenario,seedOperations,fresh,token,pass,entities}) {
  const {Organization, User, Membership, Customer, Job, Route, DispatchException, Log, Support} = entities;
  const evidence = mkdtempSync(join(tmpdir(),'trovan-synthetic-staff-'));
  console.log('Synthetic Staff screenshots:',evidence);
  const browser = await chromium.launch({headless:true});
  const unexpected = [];
  async function exercise(caseData, work, wrap=invoke=>invoke) {
    const {r,live,make,binding} = caseData;
    const identity = simulatedWorkOS(r,binding);
    const desk = await openDesk({review:r,live,identity,invoke:wrap(make(undefined,identity)),token});
    const contexts = [];
    try {
      async function open(mobile=false) {
        const context = await browser.newContext({serviceWorkers:'block',viewport:mobile ?
          {width:390,height:844} : {width:1280,height:900}});
        contexts.push(context);
        await context.route('**/*',route=>{
          if (new URL(route.request().url()).origin === desk.origin) return route.continue();
          unexpected.push('outbound request');
          return route.abort();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(4500);
        page.on('pageerror',()=>unexpected.push('script error'));
        const response = await page.goto(desk.origin);
        assert.equal(response.headers()['cache-control'],'no-store');
        await wait(page,'Staff sign-in');
        return page;
      }
      async function login(role, mobile=false, claims={}) {
        const page = await open(mobile);
        const code = identity.issue(role, claims);
        const field = page.getByLabel('Simulated WorkOS code');
        await field.fill(code);
        await field.press('Enter');
        await wait(page,role==='staff'?'Fleet support':'First owner enrollment');
        assert.equal(await page.evaluate(()=>document.cookie+localStorage.length+sessionStorage.length),'00');
        return {page,code};
      }
      await work({login,open,identity,origin:desk.origin,digest:reviewDigest(r)});
    } finally {
      await Promise.all(contexts.map(context=>context.close()));
      await desk.close();
    }
  }
  async function shot(page,name) {
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({path:join(evidence,name+'.png'),fullPage:true});
  }
  try {
    const failures = [];
    for (const role of ['preparer','approver']) {
      const review = scenario();
      await exercise(review,async({login,digest})=>{
        const {page:prep} = await login('preparer');
        await confirm(prep,'Submit for approval');
        await wait(prep,'Waiting for a second person');
        const {page:approver} = await login('approver');
        if (role==='approver') {
          await confirm(approver,'Approve enrollment');
          await wait(approver,'Approved for enrollment');
        }
        const leaving = role==='approver' ? approver : prep;
        await click(leaving,'Sign out');
        await wait(leaving,'Signed out.');
        const response = await post(role==='approver' ? prep : approver,
          {action:role==='approver' ? 'execute':'approve',digest,confirmed:true});
        if (response!==403) failures.push(role+' logout ignored');
        await fresh(async db=>{
          if (await db.getRepository(Organization).countBy({id:review.r.fleetId})) failures.push('fleet persisted');
          const rows = await db.getRepository(Log).countBy({entityId:review.r.requestId});
          if (rows!==(role==='approver'?2:1)) failures.push('unexpected decision after logout');
        });
      });
    }
    const closing = scenario();
    let interrupt = true;
    await exercise(closing,async({login,digest})=>{
      for (const action of ['prepare','approve','execute']) {
        await closing.call(action,action==='approve'?closing.r.approver:closing.r.preparer);
      }
      const {customer} = await seedOperations(closing.r);
      const {page} = await login('staff');
      await page.getByLabel('Reason for access').fill('Test interrupted exit');
      await confirm(page,'Open workspace','Confirm time-limited access to this fleet');
      await wait(page,'Save customer name');
      await click(page,'End access');
      await page.getByRole('alert').waitFor();
      if (await post(page,{action:'readRecentJobs',digest})!==403) failures.push('read after failed exit');
      if (await post(page,{action:'renameCustomer',digest,recordId:customer.id,confirmed:true,
        body:{expectedName:customer.name,name:'Not permitted'}})!==403) failures.push('write after failed exit');
      assert.deepEqual(failures,[]);
      await page.reload();
      await click(page,'Retry end access');
      await wait(page,'Access ended.');
      await fresh(async other=>{
        assert.equal(await other.getRepository(Log).countBy({organizationId:closing.r.fleetId,action:'support_session.end'}),1);
        assert.equal((await other.getRepository(Customer).findOneByOrFail({id:customer.id})).name,customer.name);
      });
    }, invoke=>async input=>{
      if (interrupt && input.action==='end') {
        interrupt = false;
        throw Error('Synthetic interruption before exit');
      }
      return invoke(input);
    });
    pass('counterpart logout blocks enrollment; interrupted exit blocks reads and writes until audited retry');
    await exercise(scenario(),async({login})=>{
      const exp = Math.floor(Date.now()/1000)+4;
      const {page} = await login('preparer',true,{exp});
      await page.getByText('Access expired. This rehearsal is closed.').waitFor({timeout:6000});
      assert.equal(await page.getByText('WorkOS user',{exact:true}).count(),0);
      assert.equal(await post(page,{action:'review'}),403);
      await page.reload();
      await wait(page,'Staff sign-in');
      await click(page,'Sign out');
      await wait(page,'Signed out.');
      pass('shorter enrollment login expiry removes identity details and permits session cleanup');
    });
    const main = scenario(), {r} = main;
    await exercise(main,async({login,open,identity,origin,digest})=>{
      const outsider = await open();
      assert.equal(await post(outsider,{action:'readRecentJobs',digest}),403);
      const code = identity.issue('preparer');
      for (const other of ['https://staff-staging.example.test',origin+'.invalid']) {
        const response = await fetch(origin+'/operation',{method:'POST',
          headers:{'content-type':'application/json',origin:other,'sec-fetch-site':'same-origin'},
          body:JSON.stringify({action:'login',code})});
        assert.equal(response.status,403);
      }
      assert.equal((await fetch(origin+'/identity.mjs')).status,403);
      assert.equal(await post(outsider,{action:'login',code,role:'staff'}),403);
      assert.equal(await post(outsider,{action:'login',code:identity.issue('preparer',{email_verified:false})}),403);
      const {page:prep,code:used} = await login('preparer');
      assert.equal(await post(outsider,{action:'login',code:used}),403);
      const {page:staff} = await login('staff');
      const op = (page,action,extra={})=>post(page,{action,digest,confirmed:true,...extra});
      assert.equal(await op(staff,'start',{reason:'Synthetic exercise'}),403);
      assert.equal(await op(prep,'prepare',{digest:'0'.repeat(64)}),403);
      assert.equal(await op(prep,'prepare',{confirmed:false}),403);
      await confirm(prep,'Submit for approval');
      await wait(prep,'Waiting for a second person');
      assert.equal(await op(prep,'approve'),403);
      assert.equal(await op(prep,'execute'),403);
      assert.equal(await op(staff,'approve'),403);
      const {page:approver} = await login('approver',true);
      await shot(approver,'approve-phone');
      await confirm(approver,'Approve enrollment');
      await wait(approver,'Approved for enrollment');
      assert.equal(await op(approver,'execute'),403);
      main.binding.verified = false;
      assert.equal(await op(prep,'execute'),403);
      main.binding.verified = true;
      main.binding.orderHash = '0'.repeat(64);
      assert.equal(await op(prep,'execute'),403);
      main.binding.orderHash = r.orderHash;
      await fresh(async db=>assert.equal(await db.getRepository(Organization).countBy({id:r.fleetId}),0));
      await click(prep,'Refresh');
      await confirm(prep,'Enroll owner');
      await wait(prep,'Owner enrolled');
      await shot(prep,'enrolled-desktop');
      await click(approver,'Refresh');
      await wait(approver,'Owner enrolled');
      assert.equal(await op(prep,'execute'),403);
      await fresh(async db=>{
        const memberships = await db.getRepository(Membership).findBy({organizationId:r.fleetId});
        assert.equal(memberships.length,1);
        assert.deepEqual(memberships[0].roles,['OWNER']);
        const user = await db.getRepository(User).findOneByOrFail({id:memberships[0].userId});
        assert.equal(user.externalId,r.owner.id);
        const rows = await db.getRepository(Log).findBy({entityId:r.requestId});
        assert.equal(rows.length,3);
        for (const action of ['prepare','approve','execute']) {
          const row = rows.find(item=>item.action==='enrollment.'+action);
          assert.equal(row.actorId,action==='approve'?r.approver.userId:r.preparer.userId);
          assert.equal(row.newValue.digest,digest);
        }
      });
      pass('separate Staff browser contexts, refused replay, origin, wrong role, approval sequence, order drift and fresh owner receipts');
      const {customer,job,route,driver,exception} = await seedOperations(r);
      await staff.getByLabel('Reason for access').fill('Test corrections on synthetic fleet');
      await confirm(staff,'Open workspace','Confirm time-limited access to this fleet');
      await wait(staff,'Save customer name');
      await staff.reload();
      await wait(staff,'Save customer name');
      assert.equal(await staff.getByLabel('Customer name',{exact:true}).inputValue(),customer.name);
      await shot(staff,'workspace-desktop');
      assert.equal(await op(staff,'suspend'),403);
      assert.equal(await op(staff,'renameCustomer',{recordId:customer.id,confirmed:false,
        body:{expectedName:customer.name,name:'Unconfirmed'}}),403);
      assert.equal(await op(staff,'renameCustomer',{recordId:customer.id,
        body:{expectedName:customer.name,name:'Incorrect',role:'owner'}}),403);
      assert.equal(await post(prep,{action:'readRecentJobs',digest}),403);
      const save = async label=>{
        const response = staff.waitForResponse(res=>res.request().postDataJSON()?.action==='readUnresolvedExceptions');
        await confirm(staff,label,'Confirm: '+label);
        await response;
        await staff.locator('#workspace[aria-busy=false]').waitFor();
        await staff.getByRole('status').filter({hasText:'Saved'}).waitFor();
      };
      await staff.getByLabel('Customer name',{exact:true}).fill('Synthetic renamed customer');
      await save('Save customer name');
      await click(staff,'View contact');
      await staff.getByLabel('Email',{exact:true}).fill('updated@example.test');
      await staff.getByLabel('Phone',{exact:true}).fill('555-0198');
      await save('Save contact');
      await staff.getByLabel('Job customer label').fill('Synthetic revised job');
      await save('Save job label');
      await staff.setViewportSize({width:390,height:844});
      await save('Assign initial driver');
      await wait(staff,'Assigned to Scoped Driver');
      await save('Acknowledge exception');
      await shot(staff,'workspace-phone');
      await click(staff,'End access');
      await wait(staff,'Access ended.');
      assert.equal(await post(staff,{action:'readRecentJobs',digest}),403);
      await fresh(async db=>{
        const get = (entity,id)=>db.getRepository(entity).findOneByOrFail({id});
        const customerRow = await get(Customer,customer.id);
        assert.equal(customerRow.name,'Synthetic renamed customer');
        assert.equal(customerRow.email,'updated@example.test');
        assert.equal(customerRow.phone,'555-0198');
        assert.equal((await get(Job,job.id)).customerName,'Synthetic revised job');
        assert.equal((await get(DispatchException,exception.id)).status,'ACKNOWLEDGED');
        assert.equal((await get(Route,route.id)).driverId,driver.id);
        const logs = await db.getRepository(Log).findBy({organizationId:r.fleetId});
        const starts = logs.filter(row=>row.action==='support_session.start');
        assert.equal(starts.length,1);
        const session = starts[0].entityId;
        assert.ok((await get(Support,session)).revokedAt);
        assert.equal(logs.filter(row=>row.action==='support_session.end' && row.entityId===session).length,1);
        for (const action of ['support_customer.rename','support_customer.correct_contact',
          'support_job.correct_customer_name','support_route.assign_initial_driver','support_exception.acknowledge']) {
          const rows = logs.filter(row=>row.action===action);
          assert.equal(rows.length,1);
          assert.equal(rows[0].actorId,r.staff.userId);
          assert.equal(rows[0].newValue.supportSessionId,session);
        }
      });
      pass('five keyboard-confirmed corrections, fresh database records, individual audits, reload without duplicate grant, exit and post-exit denial');
    });
    const revoked = scenario();
    await exercise(revoked,async({login,digest,identity})=>{
      const {page:prep} = await login('preparer');
      await confirm(prep,'Submit for approval');
      await wait(prep,'Waiting for a second person');
      const {page:approver} = await login('approver');
      approver.once('dialog',dialog=>dialog.accept());
      await click(approver,'Revoke request');
      await wait(approver,'Request revoked');
      assert.equal(await post(prep,{action:'execute',digest,confirmed:true}),403);
      identity.revoke('preparer');
      await prep.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      await wait(prep,'Access not confirmed');
      assert.equal(await prep.getByText('WorkOS user',{exact:true}).count(),0);
      assert.equal(await post(prep,{action:'review'}),403);
      pass('approver revocation blocks enrollment and simulated WorkOS session withdrawal blocks readback');
    });
    const withdrawn = scenario();
    await exercise(withdrawn,async({login,digest,identity})=>{
      for (const action of ['prepare','approve','execute']) {
        await withdrawn.call(action,action==='approve'?withdrawn.r.approver:withdrawn.r.preparer);
      }
      await seedOperations(withdrawn.r);
      const {page} = await login('staff');
      await page.getByLabel('Reason for access').fill('Check operator revocation');
      await confirm(page,'Open workspace','Confirm time-limited access to this fleet');
      await wait(page,'Save customer name');
      identity.revoke('staff');
      await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      await wait(page,'Access not confirmed');
      assert.equal(await page.getByLabel('Customer name',{exact:true}).count(),0);
      assert.equal(await post(page,{action:'readRecentJobs',digest}),403);
      pass('active Staff revocation removes customer data on return and denies new requests');
    });
    const timed = scenario({closes:Date.now()+10000});
    await exercise(timed,async({login,digest})=>{
      for (const action of ['prepare','approve','execute']) {
        await timed.call(action,action==='approve'?timed.r.approver:timed.r.preparer);
      }
      await seedOperations(timed.r);
      const {page} = await login('staff',true);
      await page.getByLabel('Reason for access').fill('Verify automatic expiry');
      await confirm(page,'Open workspace','Confirm time-limited access to this fleet');
      await wait(page,'Save customer name');
      await page.getByText('Access expired. This rehearsal is closed.').waitFor({timeout:12000});
      assert.equal(await page.getByLabel('Customer name',{exact:true}).count(),0);
      assert.equal(await post(page,{action:'readRecentJobs',digest}),403);
      pass('real clock expiry clears mobile workspace and refuses further server access');
    });
    assert.deepEqual(unexpected,[]);
    pass('no browser script errors or attempted external requests');
  } finally { await browser.close(); }
}
