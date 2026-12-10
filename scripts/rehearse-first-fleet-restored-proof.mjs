// Local recovery only: two separately provisioned/discarded clusters, no input
// database, provider, bucket, network destination, existing proof or secret.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';

const backendMain = fileURLToPath(new URL('../backend/dist/backend/src/main.js', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const secret = () => randomBytes(24).toString('hex');
const uuid = value => { assert.match(value, /^[0-9a-f-]{36}$/i); return value; };
const localhost = '127.0.0.1';

function nativeTarget(stack, scratch) {
  const info = JSON.parse(stack.checkDb(`SELECT json_build_object('name',current_database(),'port',inet_server_port(),
    'socket',current_setting('unix_socket_directories'),'data',current_setting('data_directory'),
    'id',(SELECT system_identifier::text FROM pg_control_system()))`));
  assert.equal(info.name, stack.dbName);
  assert.match(info.name, /^trovan6_audit_fleet_[a-z0-9]+$/);
  assert.match(info.socket, /^\/tmp\/trovan-fleet-socket-[A-Za-z0-9]{6}$/);
  assert.equal(statSync(info.socket).mode & 0o777, 0o700);
  assert.equal(basename(info.data), 'pgdata');
  assert.match(basename(dirname(info.data)), /^trovan-first-fleet-[A-Za-z0-9]{6}$/);
  const pg = (name, args, input) => {
    const exe = process.env.FLEET_PG_BIN ? join(process.env.FLEET_PG_BIN, name) : name;
    const out = spawnSync(exe, args, { input, encoding: 'utf8', timeout: 60000, cwd: scratch,
      env: { PATH: process.env.PATH, HOME: scratch, PGHOST: info.socket, PGPORT: String(info.port), PGUSER: 'postgres' } });
    assert.ifError(out.error); assert.equal(out.status, 0, name + ' failed on the disposable cluster: ' +
      (out.stderr || '').split('\n').filter(line => /^ERROR:|^pg_restore: error:/.test(line)).slice(0, 1).join(''));
    return out.stdout.trim();
  };
  const sql = (name, query) => pg('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-d', name], query);
  assert.equal(sql(info.name, 'SELECT system_identifier::text FROM pg_control_system()'), info.id);
  return { ...info, pg, sql };
}

function runtimeRole(target, name) {
  const user = 'proof_' + randomBytes(8).toString('hex'), pw = secret();
  target.sql(name, `CREATE ROLE ${user} LOGIN PASSWORD '${pw}';
    GRANT CONNECT ON DATABASE ${name} TO ${user}; GRANT USAGE ON SCHEMA public TO ${user};
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${user};
    GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${user};`);
  return { user, pw };
}

async function withApi({ target, db, role, storage, email, jwt, scratch }, task) {
  const portProbe = createServer(); portProbe.listen(0, localhost); await once(portProbe, 'listening');
  const { port } = portProbe.address(); await new Promise(ok => portProbe.close(ok));
  const origin = 'http://' + localhost + ':' + port, password = secret();
  const proc = spawn(process.execPath, [backendMain], { cwd: scratch, stdio: 'ignore', env: {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, NODE_ENV: 'test', HOST: localhost, PORT: String(port),
    DATABASE_HOST: localhost, DATABASE_PORT: String(target.port), DATABASE_NAME: db, DATABASE_USER: role.user,
    DATABASE_PASSWORD: role.pw, JWT_SECRET: jwt, AUTH_PROVIDER: 'local-config', ALLOW_LOCAL_AUTH: 'true',
    AUTH_SESSION_ENFORCEMENT: 'true', AUTH_ADMIN_EMAIL: email, AUTH_ADMIN_PASSWORD: password,
    AUTH_ADMIN_ROLE: 'DISPATCHER', AUTH_ADMIN_ROLES: 'DISPATCHER', PROOF_STORAGE_DIR: storage, STORAGE_MODE: 'local',
    QUEUE_REQUIRED: 'false', ENABLE_SCHEDULER: '0', SELF_SERVE_BILLING_ENABLED: 'false', SMS_NOTIFICATIONS_ENABLED: 'false',
    GEOCODING_PROVIDER: 'disabled', GRAPHQL_ENABLED: 'false', SWAGGER_ENABLED: 'false',
  } });
  const exited = once(proc, 'exit');
  const request = async (path, token, options = {}) => {
    assert.match(path, /^\/[a-z0-9/-]+$/i);
    const { headers, ...rest } = options;
    return fetch(origin + '/api' + path, { ...rest, redirect: 'error',
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, signal: AbortSignal.timeout(7000) });
  };
  try {
    const start = Date.now();
    for (;;) {
      assert.ok(proc.exitCode === null && proc.signalCode === null, 'Disposable recovery API exited during startup');
      if (await request('/auth/config').then(r => r.ok, () => false)) break;
      assert.ok(Date.now() - start < 20000, 'Disposable recovery API did not start'); await delay(120);
    }
    const login = async () => {
      const response = await request('/auth/login', null, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }) });
      assert.equal(response.status, 201, 'Real local dispatcher authentication');
      const { data } = await response.json(); assert.deepEqual(data.user.roles, ['DISPATCHER']); uuid(data.user.organizationId);
      assert.ok(data.accessToken && data.sessionId); return data;
    };
    return await task({ request, login });
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    const force = setTimeout(() => proc.kill('SIGKILL'), 4000);
    try { await exited; } finally { clearTimeout(force); }
  }
}

async function run() {
  assert.equal(process.argv.length, 2, 'No targets or files may be supplied');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-combined-proof-')));
  const dump = join(scratch, 'source.dump'), backup = join(scratch, 'independent-backup.bin');
  const jwt = secret(), a = 'dispatcher-a@example.test', b = 'dispatcher-b@example.test';
  try {
    const evidence = await withFirstFleetLocalStack(async stack => {
      const t = nativeTarget(stack, scratch), db = t.name, role = runtimeRole(t, db);
      const primary = join(dirname(t.data), 'proof-primary'); mkdirSync(primary, { mode: 0o700 });
      const settings = { target: t, db, role, storage: primary, jwt, scratch };
      // local-config bootstraps one organization slug. Create B, give that fixture
      // a distinct slug, then bootstrap A BEFORE backup. Neither tenant nor proof
      // is repaired after restore. Both actors sign in through the real endpoint.
      const foreign = await withApi({ ...settings, email: b }, ({ login }) => login());
      const foreignOrg = uuid(foreign.user.organizationId);
      assert.equal(t.sql(db, `WITH renamed AS (UPDATE organizations SET slug='synthetic-proof-b'
        WHERE slug='default' AND id='${foreignOrg}' RETURNING id) SELECT count(*) FROM renamed`), '1');
      const source = await withApi({ ...settings, email: a }, async ({ login, request }) => {
        const own = await login(), org = uuid(own.user.organizationId); assert.notEqual(org, foreignOrg);
        const route = randomUUID(), stop = randomUUID(), job = randomUUID(), js = randomUUID();
        // A representative already-arrived synthetic stop, not dispatch or planning evidence.
        t.sql(db, `BEGIN;
          INSERT INTO jobs(id,organization_id,customer_name,pickup_address,delivery_address,time_window_start,time_window_end)
          VALUES('${job}','${org}','Synthetic recovery customer','Synthetic A','Synthetic B','2030-01-02 10:00Z','2030-01-02 12:00Z');
          INSERT INTO job_stops(id,organization_id,job_id,stop_order,address) VALUES('${js}','${org}','${job}',1,'Synthetic B');
          INSERT INTO routes(id,organization_id,status,workflow_status,job_ids) VALUES('${route}','${org}','in_progress','in_progress','["${job}"]');
          INSERT INTO route_run_stops(id,organization_id,route_id,job_id,job_stop_id,stop_sequence,status)
          VALUES('${stop}','${org}','${route}','${job}','${js}',1,'ARRIVED'); COMMIT;`);
        const file = Buffer.from('%PDF-1.4\n% synthetic ' + secret() + '\n%%EOF\n'), digest = hash(file);
        const form = new FormData(); form.append('type', 'DOCUMENT');
        form.append('file', new Blob([file], { type: 'application/pdf' }), 'synthetic-recovery.pdf');
        const upload = await request('/route-run-stops/' + stop + '/proof-file', own.accessToken, { method: 'POST', body: form });
        assert.equal(upload.status, 201, 'Fixture upload through product HTTP');
        const p = (await upload.json()).data.proof; uuid(p.id);
        const key = p.metadata.storageKey;
        assert.match(key, /^[a-f0-9-]{36}\/[a-f0-9-]{36}\/\d+-[a-f0-9-]{36}-synthetic-recovery\.pdf$/);
        assert.equal(p.organizationId, org); assert.equal(p.routeRunStopId, stop); assert.equal(p.uri, 'local-proof://' + key);
        assert.equal(p.metadata.checksumSha256, digest); assert.equal(p.metadata.size, file.length);
        const url = '/proof-artifacts/' + p.id + '/download';
        const original = await request(url, own.accessToken); assert.equal(original.status, 200);
        assert.equal(hash(Buffer.from(await original.arrayBuffer())), digest);
        const primaryFile = join(primary, key); copyFileSync(primaryFile, backup, constants.COPYFILE_EXCL);
        assert.equal(hash(readFileSync(backup)), digest);
        return { url, key, digest, length: file.length, org, stop, id: p.id, primaryFile, sid: own.sessionId };
      });
      t.pg('pg_dump', ['-Fc', '--no-owner', '--no-acl', '-f', dump, db]); assert.ok(statSync(dump).size > 0);
      console.log('PASS synthetic dispatcher uploaded and downloaded original proof; independent file copy and PostgreSQL dump captured.');
      return { ...source, foreignToken: foreign.accessToken, foreignOrg, sourceSystem: t.id };
    });
    assert.equal(existsSync(evidence.primaryFile), false, 'Source storage must have been torn down before recovery');

    await withFirstFleetLocalStack(async stack => {
      const t = nativeTarget(stack, scratch);
      assert.notEqual(t.id, evidence.sourceSystem, 'Destination must be a different PostgreSQL cluster');
      const db = 'trovan6_audit_recovery_' + randomBytes(6).toString('hex');
      t.pg('createdb', [db]);
      assert.equal(t.sql(db, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), '0');
      t.pg('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', db, dump]);
      assert.equal(t.sql(db, `SELECT count(*) FROM proof_artifacts WHERE id='${evidence.id}' AND organization_id='${evidence.org}'
        AND route_run_stop_id='${evidence.stop}' AND metadata->>'checksumSha256'='${evidence.digest}'`), '1');
      const role = runtimeRole(t, db), storage = join(dirname(t.data), 'proof-recovery');
      mkdirSync(storage, { mode: 0o700 }); const destination = join(storage, evidence.key);
      await withApi({ target: t, db, role, storage, email: a, jwt, scratch }, async ({ login, request }) => {
        assert.equal(t.sql(db, `SELECT count(*) FROM auth_sessions WHERE id='${uuid(evidence.sid)}' AND organization_id='${evidence.org}'`),
          '1', 'Source dispatcher session was included in the restore');
        const own = await login(); assert.equal(own.user.organizationId, evidence.org); assert.notEqual(own.sessionId, evidence.sid);
        assert.equal(t.sql(db, `SELECT count(*) FROM auth_sessions WHERE id='${uuid(own.sessionId)}' AND organization_id='${evidence.org}'
          AND user_id='${uuid(own.user.id)}' AND revoked_at IS NULL`), '1', 'New dispatcher session exists in the restored database');
        assert.equal((await request(evidence.url)).status, 401);
        const me = await request('/auth/me', evidence.foreignToken); assert.equal(me.status, 200);
        assert.equal((await me.json()).data.user.organizationId, evidence.foreignOrg);
        assert.equal((await request(evidence.url, evidence.foreignToken)).status, 404);
        const missing = await request(evidence.url, own.accessToken);
        assert.equal(missing.status, 400); assert.equal(missing.headers.get('Content-Disposition'), null);
        assert.ok(!existsSync(destination)); assert.equal(hash(readFileSync(backup)), evidence.digest);
        mkdirSync(dirname(destination), { recursive: true }); copyFileSync(backup, destination, constants.COPYFILE_EXCL);
        const recovered = await request(evidence.url, own.accessToken);
        assert.equal(recovered.status, 200); assert.match(recovered.headers.get('Content-Disposition'), /synthetic-recovery\.pdf/);
        const bytes = Buffer.from(await recovered.arrayBuffer());
        assert.equal(bytes.length, evidence.length); assert.equal(hash(bytes), evidence.digest);
        assert.equal((await request(evidence.url, evidence.foreignToken)).status, 404, 'Restored proof must remain private to A');
      });
    });
    console.log('PASS different PostgreSQL cluster restored into an empty DB. Fresh DISPATCHER session confirmed in that database: expected missing-file error before copy, then HTTP 200 and original SHA-256/length.');
    console.log('PASS no session 401; real pre-backup dispatcher B session /auth/me 200 for its own organization, A proof 404 before and after object copy.');
    console.log('Local authenticated application + SQL dump + filesystem proof recovery only. Hosted R2, WorkOS and retention/RPO/RTO remain unverified.');
  } finally { rmSync(scratch, { recursive: true }); }
}
await run();
