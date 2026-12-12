// Internal to the opt-in disposable P0 restore drill. No hosted mode, URL
// arguments, inherited auth, source jobs worker, saved tokens or retry-to-pass.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const backend = resolve(dirname(here), '../backend');
const phases = { prepare: 'trovan6_audit_p0', verify: 'trovan6_audit_restore' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const email = 'p0-owner@example.test';
const marker = nonce => 'trovan-disposable-restore:' + nonce;
export function checkRestoreTarget(phase, url, nonce, workdir) {
  // Reject ambiguity *before* connecting or importing Nest/dotenv.
  const db = new URL(url);
  assert.ok(Object.hasOwn(phases, phase) && uuid.test(nonce), 'Unknown restore challenge');
  assert.ok(db.protocol === 'postgresql:' && db.hostname === '127.0.0.1' && db.port &&
    db.pathname === '/' + phases[phase] && !db.search && !db.hash, 'Not the disposable loopback database');
  for (const folder of [workdir, dirname(workdir)]) {
    assert.ok(['.env', '.env.local'].every(name => !existsSync(join(folder, name))), 'Dotenv files not allowed');
  }
}

// The caller stamps a fresh nonce on the source and brand-new destination
// through its own local socket. A matching database *name* alone is not proof.
export function restoreRunMarker(nonce) {
  assert.ok(uuid.test(nonce), 'Invalid restore nonce');
  return marker(nonce);
}

export function runRestoreAccessPhase({ phase, url, nonce, cwd, jwtSecret, loginPassword, challenge }) {
  checkRestoreTarget(phase, url, nonce, cwd);
  assert.ok(jwtSecret?.length >= 32 && loginPassword?.length >= 16, 'Temporary credentials required');
  return new Promise((resolveRun, reject) => {
    const child = fork(here, [], { cwd, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {
      PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url, AUTH_PROVIDER: 'local-config',
      ALLOW_LOCAL_AUTH: 'true', AUTH_SESSION_ENFORCEMENT: 'true', JWT_SECRET: jwtSecret,
      AUTH_ADMIN_EMAIL: email, AUTH_ADMIN_PASSWORD: loginPassword, AUTH_ADMIN_ROLES: 'OWNER,ADMIN,DISPATCHER',
      AUTH_ADMIN_ROLE: 'OWNER', GRAPHQL_ENABLED: 'false', ENABLE_SCHEDULER: '0', GEOCODING_PROVIDER: 'disabled',
      SMS_NOTIFICATIONS_ENABLED: 'false', SELF_SERVE_BILLING_ENABLED: 'false', STORAGE_MODE: 'local',
    } });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
    let result;
    child.on('message', message => { result = message; });
    child.once('error', () => { clearTimeout(timer); reject(Error('Restore check child could not start')); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0 && result?.ok) resolveRun(result.challenge ?? null);
      else reject(Error('Restore check failed: ' + (result?.step ?? phase)));
    });
    child.send({ phase, nonce, challenge });
  });
}

// Only the private child IPC channel carries the short-lived synthetic bearer
// challenge between the two fresh app processes; never put it in a log/receipt.
async function runChild({ phase, nonce, challenge }) {
  let app, db, step = 'target';
  let result;
  const stage = value => { step = value; };
  try {
    checkRestoreTarget(phase, process.env.DATABASE_URL, nonce, process.cwd());
    const require = createRequire(join(backend, 'package.json'));
    const { Client } = require('pg');
    db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3500 });
    await db.connect();
    const verifyMarker = async (query, target) => {
      const rows = await query("SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
      assert.ok(rows.length === 1 && rows[0].name === target && rows[0].marker === marker(nonce));
    };
    await verifyMarker(async sql => (await db.query(sql)).rows, phases[phase]);
    stage('new application on marked database');
    const { AppModule } = require(join(backend, 'dist/backend/src/app.module.js'));
    const { Test } = require('@nestjs/testing');
    const { DataSource } = require('typeorm');
    const { JwtService } = require('@nestjs/jwt');
    const request = require('supertest');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    await verifyMarker(sql => app.get(DataSource).query(sql), phases[phase]);
    const http = request(app.getHttpServer());
    const get = (path, token) => http.get(path).set('Authorization', 'Bearer ' + token);
    const login = async () => (await http.post('/api/auth/login').send({
      email, password: process.env.AUTH_ADMIN_PASSWORD,
    }).expect(201)).body;
    stage('fresh owner login');
    const owner = await login();
    assert.ok(owner.sessionId && owner.accessToken && owner.user?.organizationId);
    if (phase === 'prepare') {
      stage('existing P0 tenant fixtures');
      const { rows: jobs } = await db.query("SELECT id FROM jobs WHERE customer_name='Synthetic P0 customer' AND organization_id=$1", [owner.user.organizationId]);
      assert.equal(jobs.length, 1);
      const { rows: foreign } = await db.query("SELECT user_id, id, email, organization_id FROM auth_sessions WHERE revoked_at IS NULL AND organization_id <> $1 AND email = 'foreign-' || user_id::text || '@example.test'", [owner.user.organizationId]);
      assert.equal(foreign.length, 1);
      const other = foreign[0];
      const foreignToken = await app.get(JwtService).signAsync({ sub: other.user_id, sid: other.id,
        organizationId: other.organization_id, email: other.email, roles: ['DISPATCHER'] });
      const path = '/api/jobs/' + jobs[0].id;
      stage('pre-backup positive controls');
      await get(path, owner.accessToken).expect(200);
      await get('/api/jobs', foreignToken).expect(200);
      await get(path, foreignToken).expect(404);
      const fresh = await login();
      assert.notEqual(fresh.sessionId, owner.sessionId);
      stage('pre-backup session revocation');
      await http.delete('/api/auth/sessions/' + owner.sessionId).set('Authorization', 'Bearer ' + fresh.accessToken).expect(200);
      await get(path, owner.accessToken).expect(401);
      result = { ok: true, challenge: { jobId: jobs[0].id, ownerOrg: owner.user.organizationId,
        revokedSid: owner.sessionId, revokedToken: owner.accessToken, foreignToken } };
    } else {
      assert.ok(challenge && owner.user.organizationId === challenge.ownerOrg && owner.sessionId !== challenge.revokedSid);
      const path = '/api/jobs/' + challenge.jobId;
      stage('restored owner job readback');
      const job = (await get(path, owner.accessToken).expect(200)).body.job;
      assert.ok(job.id === challenge.jobId && job.customerName === 'Synthetic P0 customer' && job.organizationId === challenge.ownerOrg);
      stage('restored foreign identity and job denial');
      const list = (await get('/api/jobs', challenge.foreignToken).expect(200)).body.jobs;
      assert.ok(Array.isArray(list) && list.every(other => other.id !== challenge.jobId));
      await get(path, challenge.foreignToken).expect(404);
      stage('pre-backup token still revoked');
      await get(path, challenge.revokedToken).expect(401);
      result = { ok: true };
    }
  } finally {
    try { if (app) await app.close(); } finally {
      try { if (db) await db.end(); } finally {
        // Report fixed phase names, not raw errors, URLs or request objects.
        process.send(result ?? { ok: false, step });
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  if (!process.send) throw Error('Use npm run test:integration:p0 -- --restore-rehearsal on a disposable local stack');
  process.once('message', payload => runChild(payload).then(() => process.disconnect()).catch(() => {
    process.exitCode = 1;
    process.disconnect();
  }));
}
