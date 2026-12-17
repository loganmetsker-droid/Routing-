import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { h04Scope, correlation, vehicleRef, recordH04Result, prepareH04Receipt, retainedPath } from './hosted-h04-receipt.mjs';
const env = { GITHUB_ACTIONS: 'true', TROVAN_RELEASE_TARGET: 'staging', TROVAN_H04_CI_RECEIPT:'true',
  RELEASE_SHA:'abcdef0123'.repeat(4), GITHUB_RUN_ID:'12345678', GITHUB_RUN_ATTEMPT:'2', H04_BROWSER_OUTCOME:'success' };
const names = ['authenticated-live-session','create-through-ui-and-api','update-through-ui-and-api',
  'driver-create-through-ui-and-api','vehicle-create-through-ui-and-api','job-create-through-ui-and-api',
  'browser-reload-all-core-entities','sign-out-clears-session','sign-out-sign-in-round-trip','fresh-browser-context-and-api-read-all-core-entities'];
const sensitive = 'private-value-for-negative-control';
const rows = names.map(checkpoint => ({ checkpoint, status:'passed', fixtureId:sensitive, responseBody:{ private:sensitive } }));
const isolated = fn => { const d = mkdtempSync(join(tmpdir(),'trovan-h04-receipt-')); try { fn(d); }
  finally { rmSync(d,{recursive:true}); } };
const read = dir => JSON.parse(readFileSync(join(dir,retainedPath),'utf8'));
const intermediate = dir => join(dir,'.tmp/launch-audit/h04-12345678-2.receipt.json');
const err = /H04 receipt could not be verified/;

test('redaction exports only fixed fields and proven checkpoints, no evidence IDs or nested values', () => isolated(d => {
  recordH04Result(env,'passed',rows,d);
  let ready = false;
  prepareH04Receipt(env,d,() => {ready=true;});
  assert.equal(ready,true);
  assert.deepEqual(read(d),{schema:1,case:'H04',environment:'staging',releaseSha:env.RELEASE_SHA,workflowRunId:'12345678',attempt:'2',
    status:'passed',verifiedCheckpoints:names});
  assert.ok(!readFileSync(intermediate(d),'utf8').includes(sensitive));
}));

test('partial runs retain only confirmed prefix; missing, tampered or mismatched receipts never attest success', () => {
  for (const variant of ['partial','missing','stale','injectedStatus','badOrder','extra','symlink']) isolated(d => {
    if (variant!=='missing') {
      recordH04Result(env,'incomplete',rows.slice(0,2),d);
      if (variant!=='partial') {
        const path=intermediate(d), data=JSON.parse(readFileSync(path));
        if (variant==='stale') data.releaseSha='0'.repeat(40);
        if (variant==='injectedStatus') data.status=sensitive;
        if (variant==='badOrder') data.verifiedCheckpoints=[names[1]];
        if (variant==='extra') data.customerId=sensitive;
        if (variant==='symlink') {
          const other=join(d,'not-the-case'); writeFileSync(other,JSON.stringify(data));
          rmSync(path); symlinkSync(other,path);
        } else writeFileSync(path,JSON.stringify(data));
      }
    }
    let ready=false;
    assert.throws(() => prepareH04Receipt(env,d,() => {ready=true;}),err);
    assert.equal(ready,true);
    assert.equal(read(d).status,'incomplete');
    assert.deepEqual(read(d).verifiedCheckpoints,variant==='partial'?names.slice(0,2):[]);
  });
});

test('failed browser step with no evidence marks coverage unknown and never reuses stale output', () => isolated(d => {
  prepareH04Receipt({...env,H04_BROWSER_OUTCOME:'failure'},d);
  assert.equal(read(d).status,'incomplete'); assert.deepEqual(read(d).verifiedCheckpoints,[]);
  let ready=false;
  assert.throws(()=>prepareH04Receipt({...env,H04_BROWSER_OUTCOME:'failure'},d,()=>{ready=true;}),/EEXIST/);
  assert.equal(ready,false);
}));

test('only a bound staging CI attempt may record fixed-order facts; shared run prefixes get different vehicle identifiers', () => isolated(d => {
  for (const override of [{TROVAN_RELEASE_TARGET:'production'}, {GITHUB_ACTIONS:'false'}, {GITHUB_RUN_ID:'../x'},
    {GITHUB_RUN_ATTEMPT:'0'},{RELEASE_SHA:'main'},{TROVAN_H04_CI_RECEIPT:''}]) assert.throws(()=>h04Scope({...env,...override}),err);
  for (const invalid of [rows.slice(0,-1),rows.slice().reverse(),[...rows,{checkpoint:sensitive,status:'passed'}]]) {
    assert.throws(()=>recordH04Result(env,'passed',invalid,d),err);
  }
  assert.notEqual(vehicleRef(correlation(h04Scope(env))).slice(0,10),
    vehicleRef(correlation(h04Scope({...env,GITHUB_RUN_ATTEMPT:'3'}))).slice(0,10));
}));

test('release uploads exactly one seven-day H04 file, without raw browser or provider material', () => {
  const workflow=load(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'));
  assert.deepEqual(Object.keys(workflow.on),['workflow_dispatch']);
  const steps=workflow.jobs.promote.steps;
  const prepare=steps.find(s=>s.id==='h04_receipt'), upload=steps.find(s=>s.name==='Retain redacted H04 reconciliation receipt');
  assert.ok(steps.findIndex(s=>s.id==='hosted_customer')<steps.indexOf(prepare));
  assert.ok(steps.indexOf(prepare)<steps.indexOf(upload));
  assert.ok(prepare.if.includes('verify_staging') && prepare.if.includes("outcome == 'failure'"));
  assert.deepEqual(Object.keys(prepare.env).sort(),['H04_BROWSER_OUTCOME','RELEASE_SHA','TROVAN_H04_CI_RECEIPT','TROVAN_RELEASE_TARGET']);
  assert.ok(upload.if.includes("steps.h04_receipt.outputs.ready == 'true'"));
  assert.equal(upload.with.path,retainedPath); assert.equal(upload.with['retention-days'],7);
  assert.equal(upload.with['if-no-files-found'],'error'); assert.equal(upload['continue-on-error'],undefined);
});
