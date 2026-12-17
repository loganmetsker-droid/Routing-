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

// Accept only the four objects independently downloaded by the dispatcher.
// The backup cannot choose a source path or point outside this local fixture.
function copyJourneyFiles(target, journey, storage, scratch) {
  const org = uuid(journey.organizationId);
  assert.equal(journey.receipts.length, 2);
  const copies = journey.receipts.flatMap(receipt => {
    const stop = uuid(receipt.stopId);
    const proofs = JSON.parse(target.sql(target.name, `SELECT json_agg(json_build_object(
        'id', id, 'key', metadata->>'storageKey', 'digest', metadata->>'checksumSha256',
        'name', metadata->>'originalName', 'size', metadata->>'size', 'uri', uri))
      FROM proof_artifacts WHERE organization_id='${org}' AND route_run_stop_id='${stop}'
        AND type IN ('BOL', 'DOCUMENT')`));
    assert.equal(proofs.length, 2);
    return receipt.files.map(file => {
      const proof = proofs.find(p => p.name === file.name && p.digest === file.sha256);
      assert.ok(proof);
      const {key, digest, name} = proof, id = uuid(proof.id);
      assert.match(key, /^[a-f0-9-]{36}\/[a-f0-9-]{36}\/\d+-[a-f0-9-]{36}-synthetic-(?:bol|document)\.pdf$/);
      assert.ok(key.startsWith(org + '/' + stop + '/') && key.endsWith('-' + name));
      assert.equal(proof.uri, 'local-proof://' + key);
      const primaryFile = join(storage, key), backup = join(scratch, id + '.bin');
      assert.equal(realpathSync(primaryFile), realpathSync(storage) + '/' + key);
      copyFileSync(primaryFile, backup, constants.COPYFILE_EXCL);
      const bytes = readFileSync(backup);
      assert.equal(hash(bytes), digest); assert.equal(bytes.length, Number(proof.size));
      return {id, stop, name, key, digest, length: bytes.length, backup, primaryFile,
        url: '/proof-artifacts/' + id + '/download'};
    });
  });
  assert.equal(new Set(copies.map(file => file.id)).size, 4);
  return copies;
}

async function run() {
  const sameJobs = process.argv[2] === '--same-jobs';
  assert.equal(process.argv.length, sameJobs ? 3 : 2, 'No targets or files may be supplied');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-combined-proof-')));
  const dump = join(scratch, 'source.dump'), backup = join(scratch, 'independent-backup.bin');
  const jwt = secret(), a = 'dispatcher-a@example.test', b = 'dispatcher-b@example.test';
  try {
    const evidence = await withFirstFleetLocalStack(async stack => {
      const t = nativeTarget(stack, scratch), db = t.name, role = runtimeRole(t, db);
      const primary = sameJobs ? join(dirname(t.data), 'work', '.local-storage', 'proof-artifacts')
        : join(dirname(t.data), 'proof-primary');
      if (!sameJobs) mkdirSync(primary, { mode: 0o700 });
      const settings = { target: t, db, role, storage: primary, jwt, scratch };
      // local-config bootstraps one organization slug. Create B, give that fixture
      // a distinct slug, then bootstrap A BEFORE backup. Neither tenant nor proof
      // is repaired after restore. Both actors sign in through the real endpoint.
      const foreign = await withApi({ ...settings, email: b }, ({ login }) => login());
      const foreignOrg = uuid(foreign.user.organizationId);
      assert.equal(t.sql(db, `WITH renamed AS (UPDATE organizations SET slug='synthetic-proof-b'
        WHERE slug='default' AND id='${foreignOrg}' RETURNING id) SELECT count(*) FROM renamed`), '1');
      const journey = sameJobs
        ? await (await import('./rehearse-first-fleet-planning.mjs')).runPlanningJourney(stack, true)
        : null;
      const source = await withApi({ ...settings, email: a }, async ({ login, request }) => {
        const own = await login(), org = uuid(own.user.organizationId); assert.notEqual(org, foreignOrg);
        if (sameJobs) {
          assert.equal(journey.organizationId, org);
          const files = copyJourneyFiles(t, journey, primary, scratch);
          return {org, sid: own.sessionId, files, journey};
        }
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
        return { org, sid: own.sessionId, files: [{ url, key, digest, length: file.length, stop, id: p.id,
          name: 'synthetic-recovery.pdf', primaryFile, backup }] };
      });
      t.pg('pg_dump', ['-Fc', '--no-owner', '--no-acl', '-f', dump, db]); assert.ok(statSync(dump).size > 0);
      console.log('PASS PostgreSQL dump and independent copies of ' + source.files.length + ' original proof file(s) captured.');
      return { ...source, foreignToken: foreign.accessToken, foreignOrg, sourceSystem: t.id };
    }, { reviewedRoad: sameJobs, candidateOptimizer: sameJobs });
    for (const file of evidence.files) {
      assert.equal(existsSync(file.primaryFile), false, 'Source storage must have been torn down before recovery');
    }

    await withFirstFleetLocalStack(async stack => {
      const t = nativeTarget(stack, scratch);
      assert.notEqual(t.id, evidence.sourceSystem, 'Destination must be a different PostgreSQL cluster');
      const db = 'trovan6_audit_recovery_' + randomBytes(6).toString('hex');
      t.pg('createdb', [db]);
      assert.equal(t.sql(db, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), '0');
      t.pg('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', db, dump]);
      const role = runtimeRole(t, db), storage = join(dirname(t.data), 'proof-recovery');
      mkdirSync(storage, { mode: 0o700 });
      await withApi({ target: t, db, role, storage, email: a, jwt, scratch }, async ({ login, request }) => {
        assert.equal(t.sql(db, `SELECT count(*) FROM auth_sessions WHERE id='${uuid(evidence.sid)}' AND organization_id='${evidence.org}'`),
          '1', 'Source dispatcher session was included in the restore');
        const own = await login(); assert.equal(own.user.organizationId, evidence.org); assert.notEqual(own.sessionId, evidence.sid);
        assert.equal(t.sql(db, `SELECT count(*) FROM auth_sessions WHERE id='${uuid(own.sessionId)}' AND organization_id='${evidence.org}'
          AND user_id='${uuid(own.user.id)}' AND revoked_at IS NULL`), '1', 'New dispatcher session exists in the restored database');
        const me = await request('/auth/me', evidence.foreignToken); assert.equal(me.status, 200);
        assert.equal((await me.json()).data.user.organizationId, evidence.foreignOrg);
        if (sameJobs) {
          const {routeId, receipts} = evidence.journey;
          const read = async path => {
            assert.equal((await request(path)).status, 401);
            assert.equal((await request(path, evidence.foreignToken)).status, 404);
            const response = await request(path, own.accessToken);
            assert.equal(response.status, 200);
            return (await response.json()).data;
          };
          const detail = await read('/route-runs/' + uuid(routeId));
          assert.equal(detail.routeRun.id, routeId);
          assert.equal(detail.routeRun.status, 'completed');
          assert.equal(detail.stops.length, 2);
          for (const receipt of receipts) {
            const {job} = await read('/jobs/' + uuid(receipt.jobId));
            assert.equal(job.id, receipt.jobId);
            assert.equal(job.assignedRouteId, routeId);
            assert.equal(job.status, 'completed');
            assert.ok(detail.stops.some(s => s.id === receipt.stopId && s.jobId === job.id && s.status === 'SERVICED'));
          }
          console.log('PASS restored the original completed route, both CSV jobs and both serviced stops; anonymous 401, other company 404.');
        }
        for (const file of evidence.files) {
          assert.equal(t.sql(db, `SELECT count(*) FROM proof_artifacts WHERE id='${file.id}' AND organization_id='${evidence.org}'
            AND route_run_stop_id='${file.stop}' AND metadata->>'checksumSha256'='${file.digest}'`), '1');
          const destination = join(storage, file.key);
          assert.equal((await request(file.url)).status, 401);
          assert.equal((await request(file.url, evidence.foreignToken)).status, 404);
          const missing = await request(file.url, own.accessToken);
          assert.equal(missing.status, 400); assert.equal(missing.headers.get('Content-Disposition'), null);
          assert.ok(!existsSync(destination)); assert.equal(hash(readFileSync(file.backup)), file.digest);
          mkdirSync(dirname(destination), { recursive: true });
          copyFileSync(file.backup, destination, constants.COPYFILE_EXCL);
          const recovered = await request(file.url, own.accessToken);
          assert.equal(recovered.status, 200); assert.ok(recovered.headers.get('Content-Disposition')?.includes(file.name));
          const bytes = Buffer.from(await recovered.arrayBuffer());
          assert.equal(bytes.length, file.length); assert.equal(hash(bytes), file.digest);
          assert.equal((await request(file.url, evidence.foreignToken)).status, 404, 'Restored proof must remain private to A');
          assert.equal((await request(file.url)).status, 401);
          console.log('PASS restored proof: ' + file.stop + ' ' + file.name + ' ' + file.digest);
        }
      });
    });
    console.log('PASS different PostgreSQL cluster restored into an empty DB. Fresh DISPATCHER session confirmed in that database: expected missing-file error before copy, then HTTP 200 and original SHA-256/length.');
    console.log('PASS no session 401; real pre-backup dispatcher B session /auth/me 200 for its own organization, A proof 404 before and after object copy.');
    console.log('Local authenticated application + SQL dump + filesystem proof recovery only. Hosted R2, WorkOS and retention/RPO/RTO remain unverified.');
  } finally { rmSync(scratch, { recursive: true }); }
}
await run();
