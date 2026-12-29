// Local recovery only: two separately provisioned/discarded clusters, no input
// database, provider, bucket, network destination, existing proof or secret.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { assertProofQueue, assertReport } from './first-fleet-exports.mjs';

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
  return {
    ...info, sql, storageRoot: dirname(info.data),
    create: db => pg('createdb', [db]),
    dump: file => pg('pg_dump', ['-Fc', '--no-owner', '--no-acl', '-f', file, info.name]),
    restore: (db, file) => pg('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', db, file]),
  };
}

// Run archive tools inside this stack's pinned image. No host-side database
// credentials, mount of a backup directory or alternate database URL.
function recoveryTarget(stack, scratch) {
  if (!stack.retainedCluster) return nativeTarget(stack, scratch);
  const { container, dockerHost, pgPort, scratch: storageRoot } = stack.retainedCluster;
  assert.equal(process.env.FLEET_RETAIN_FIXTURES, '1');
  assert.match(container, /^[a-f0-9]{64}$/);
  assert.match(stack.dbName, /^trovan6_audit_fleet_[a-f0-9]{10}$/);
  assert.match(basename(storageRoot), /^trovan-first-fleet-[A-Za-z0-9]{6}$/);
  assert.equal(statSync(storageRoot).mode & 0o777, 0o700);
  const exec = (tool, args, input) => {
    const proc = spawnSync('docker', ['--host', dockerHost, 'exec', '-i', container, tool, ...args],
      { input, env: { PATH: process.env.PATH, HOME: scratch }, timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, tool + ' failed in the owned recovery fixture');
    return proc.stdout;
  };
  const name = stack.dbName;
  let created;
  const sql = (db, query) => {
    assert.ok(db === name || (created && db === created));
    return exec('psql', ['-U', 'postgres', '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', db], query).toString().trim();
  };
  const identity = 'SELECT system_identifier::text FROM pg_control_system()';
  const id = stack.checkDb(identity);
  assert.match(id, /^\d+$/);
  assert.equal(sql(name, identity), id, 'Container and loopback must identify the same cluster');
  const major = sql(name, 'SELECT current_setting(\'server_version_num\')::int / 10000');
  for (const tool of ['pg_dump', 'pg_restore']) {
    assert.equal(exec(tool, ['--version']).toString().match(/PostgreSQL\) (\d+)/)?.[1], major);
  }
  console.log('PASS PostgreSQL archive tools match owned cluster major ' + major);
  return {
    id, name, sql, storageRoot, port: pgPort,
    create(db) {
      assert.match(db, /^trovan6_audit_recovery_[a-f0-9]{12}$/);
      assert.equal(created, undefined);
      exec('createdb', ['-U', 'postgres', db]);
      created = db;
    },
    dump(file) {
      const bytes = exec('pg_dump', ['-U', 'postgres', '-Fc', '--no-owner', '--no-acl', name]);
      assert.equal(bytes.subarray(0, 5).toString(), 'PGDMP');
      writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    },
    restore(db, file) {
      assert.ok(created && db === created);
      exec('pg_restore', ['-U', 'postgres', '--exit-on-error', '--no-owner', '--no-acl', '-d', db], readFileSync(file));
    },
  };
}

function signatureDigest(target, db, journey) {
  const stops = journey.receipts.map(r => "'" + uuid(r.stopId) + "'").join(',');
  const required = journey.receipts.filter(r => r.signatureRequired);
  assert.equal(required.length, 1);
  const rows = JSON.parse(target.sql(db, "SELECT COALESCE(json_agg(json_build_object('id',id,'stop',route_run_stop_id,'metadata',metadata))::text,'[]') " +
    "FROM proof_artifacts WHERE type='SIGNATURE' AND organization_id='" + uuid(journey.organizationId) +
    "' AND route_run_stop_id IN (" + stops + ")"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stop, required[0].stopId);
  assert.ok(rows[0].metadata.strokes.length);
  return hash(JSON.stringify(rows[0]));
}

// Compare the entire disposable fixture before any new login can add audit
// rows or refresh a membership. Keep row contents inside PostgreSQL.
function historySnapshot(target, db) {
  return ['audit_logs', 'organization_memberships', 'proof_capture_actions', 'proof_upload_intents'].map(table => {
    const snapshot = JSON.parse(target.sql(db, `SELECT json_build_object(
      'count', count(*), 'digest', encode(sha256(convert_to(
        jsonb_agg(to_jsonb(entry) ORDER BY entry.id)::text, 'UTF8')), 'hex'))
      FROM ${table} entry`));
    assert.ok(snapshot.count > 0, 'Missing recovery history: ' + table);
    assert.match(snapshot.digest, /^[a-f\d]{64}$/);
    return snapshot;
  });
}

async function checkRestoredSummaries(request, ownToken, evidence) {
  for (const path of ['/dispatch/board?proofStatus=true', '/metrics/overview']) {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, evidence.revokedToken)).status, 401);
    for (const [token, visits] of [[ownToken, evidence.journey.receipts], [evidence.foreignToken, []]]) {
      const response = await request(path, token);
      assert.equal(response.status, 200);
      const { data } = await response.json();
      if (path === '/metrics/overview') {
        assertReport({ ...data, routeStatusBreakdown: data.routeStatusBreakdown ?? data.items }, visits);
      } else {
        assertProofQueue(data.routeRunStops, visits);
      }
    }
  }
  console.log('PASS restored proof queue and Reports match the original visits; other fleet empty; anonymous and revoked denied.');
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
    if (path !== '/dispatch/board?proofStatus=true') assert.match(path, /^\/[a-z0-9/-]+$/i);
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
function journeyProofBindings(target, db, journey) {
  const org = uuid(journey.organizationId);
  assert.equal(journey.receipts.length, 2);
  const bindings = journey.receipts.flatMap(receipt => {
    const stop = uuid(receipt.stopId);
    const proofs = JSON.parse(target.sql(db, `SELECT json_agg(json_build_object(
        'id', id, 'type', type, 'provider', metadata->>'storageProvider',
        'key', metadata->>'storageKey', 'digest', metadata->>'checksumSha256',
        'name', metadata->>'originalName', 'size', metadata->>'size', 'uri', uri))
      FROM proof_artifacts WHERE organization_id='${org}' AND route_run_stop_id='${stop}'
        AND type IN ('BOL', 'DOCUMENT')`));
    assert.equal(proofs?.length, 2, 'Expected two file proofs for this stop');
    assert.deepEqual(receipt.files.map(f => f.name).sort(), ['synthetic-bol.pdf', 'synthetic-document.pdf']);
    return receipt.files.map(file => {
      const proof = proofs.find(p => p.name === file.name && p.digest === file.sha256);
      assert.ok(proof, 'Proof must match the dispatcher download for this stop');
      assert.equal(proof.type, file.name === 'synthetic-bol.pdf' ? 'BOL' : 'DOCUMENT', 'Unexpected proof kind');
      assert.equal(proof.provider, 'local');
      const {key, digest, name} = proof, id = uuid(proof.id);
      assert.match(key, /^[a-f0-9-]{36}\/[a-f0-9-]{36}\/\d+-[a-f0-9-]{36}-synthetic-(?:bol|document)\.pdf$/);
      assert.ok(key.startsWith(org + '/' + stop + '/') && key.endsWith('-' + name));
      assert.equal(proof.uri, 'local-proof://' + key);
      const length = Number(proof.size);
      assert.ok(Number.isSafeInteger(length) && length > 0);
      return {id, stop, type: proof.type, name, key, digest, length};
    });
  });
  assert.equal(new Set(bindings.map(file => file.id)).size, 4);
  assert.equal(new Set(bindings.map(file => file.key)).size, 4);
  return bindings;
}

export function copyJourneyFiles(target, journey, storage, scratch) {
  return journeyProofBindings(target, target.name, journey).map(binding => {
    const {id, key, digest, length} = binding;
    const primaryFile = join(storage, key), backup = join(scratch, id + '.bin');
    assert.equal(realpathSync(primaryFile), realpathSync(storage) + '/' + key);
    copyFileSync(primaryFile, backup, constants.COPYFILE_EXCL);
    const bytes = readFileSync(backup);
    assert.equal(hash(bytes), digest, 'Proof backup digest mismatch');
    assert.equal(bytes.length, length);
    return {...binding, backup, primaryFile, url: '/proof-artifacts/' + id + '/download'};
  });
}

export function assertRestoredJourneyBindings(target, db, journey, files) {
  const expected = files.map(({id, stop, type, name, key, digest, length}) =>
    ({id, stop, type, name, key, digest, length}));
  assert.deepEqual(journeyProofBindings(target, db, journey), expected, 'Restored proof binding changed');
}

// Compare both databases to the decisions read back in the browser, not just
// to each other: a consistent but stale source is still a failed rehearsal.
export function assertCorrectedDestinations(target, db, journey) {
  const { receipts, corrections } = journey;
  assert.equal(receipts.length, 2);
  const rows = JSON.parse(target.sql(db, `SELECT json_agg(row_to_json(q)) FROM (
    SELECT j.id AS job, s.id AS source, s.address, s.location AS pin, s.superseded_at IS NULL AS active,
      j.delivery_address AS destination, j.delivery_location AS location, j.signature_policy AS policy,
      r.id AS stop, r.stop_sequence AS seq, r.proof_required AS required
    FROM jobs j JOIN job_stops s ON s.job_id=j.id AND s.organization_id=j.organization_id
    LEFT JOIN route_run_stops r ON r.job_stop_id=s.id AND r.job_id=j.id AND r.route_id='${uuid(journey.routeId)}'
    WHERE j.organization_id='${uuid(journey.organizationId)}'
      AND j.id IN (${receipts.map(r => "'" + uuid(r.jobId) + "'").join(',')})
  ) q`));
  assert.equal(rows?.length, 4);
  assert.equal(new Set(rows.map(row => uuid(row.source))).size, 4);
  for (const [index, receipt] of receipts.entries()) {
    const job = receipt.jobId;
    const { original, current, policy } = corrections[job];
    const shared = { job, destination: current.address, location: current.pin, policy };
    const pair = rows.filter(row => row.job === job);
    assert.deepEqual(pair.find(row => !row.active), {
      ...shared, ...original, active: false, stop: null, seq: null, required: null,
    });
    assert.deepEqual(pair.find(row => row.active), {
      ...shared, ...current, active: true, stop: receipt.stopId, seq: index + 1, required: receipt.signatureRequired,
    });
  }
}

async function run() {
  const correctStops = process.argv[2] === '--corrected-stops';
  const sameJobs = process.argv[2] === '--same-jobs' || correctStops;
  const browserActions = sameJobs && process.argv[3] === '--browser-actions';
  assert.ok(!correctStops || browserActions, 'Corrections require browser handoff');
  assert.equal(process.argv.length, browserActions ? 4 : sameJobs ? 3 : 2, 'No targets or files may be supplied');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'trovan-combined-proof-')));
  const dump = join(scratch, 'source.dump'), backup = join(scratch, 'independent-backup.bin');
  const jwt = secret(), a = 'dispatcher-a@example.test', b = 'dispatcher-b@example.test';
  try {
    const evidence = await withFirstFleetLocalStack(async stack => {
      const t = recoveryTarget(stack, scratch), db = t.name, role = runtimeRole(t, db);
      const primary = sameJobs ? join(t.storageRoot, 'work', '.local-storage', 'proof-artifacts')
        : join(t.storageRoot, 'proof-primary');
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
        ? await (await import('./rehearse-first-fleet-planning.mjs')).runPlanningJourney(stack, true, { browserActions, correctStops })
        : null;
      const source = await withApi({ ...settings, email: a }, async ({ login, request }) => {
        const own = await login(), org = uuid(own.user.organizationId); assert.notEqual(org, foreignOrg);
        if (sameJobs) {
          assert.equal(journey.organizationId, org);
          const files = copyJourneyFiles(t, journey, primary, scratch);
          const routePath = '/route-runs/' + uuid(journey.routeId);
          assert.equal((await request(routePath, own.accessToken)).status, 200);
          assert.equal((await request('/auth/logout', own.accessToken, { method: 'POST' })).status, 201);
          assert.equal((await request(routePath, own.accessToken)).status, 401);
          return {org, sid: own.sessionId, files, journey, revokedToken: own.accessToken};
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
      if (sameJobs) {
        // A complete backup must preserve replays as well as the proof bytes.
        const receipts = t.sql(db, `SELECT count(*), count(DISTINCT p.id), count(DISTINCT i.id), count(DISTINCT e.id)
          FROM proof_capture_actions a
          JOIN proof_artifacts p ON p.id=a.proof_id AND p.route_run_stop_id=a.route_run_stop_id
            AND p.organization_id=a.organization_id AND p.created_by_user_id=a.actor_id AND p.type=a.kind
          JOIN stop_events e ON e.route_run_stop_id=p.route_run_stop_id AND e.organization_id=p.organization_id
            AND e.event_type='PROOF_CAPTURED' AND e.payload->>'proofId'=p.id::text
          LEFT JOIN proof_upload_intents i ON i.id=a.intent_id AND i.proof_id=p.id AND i.status='completed'
            AND i.storage_uri=p.uri AND i.organization_id=p.organization_id AND i.route_run_stop_id=p.route_run_stop_id
          WHERE a.route_id='${uuid(journey.routeId)}' AND a.organization_id='${uuid(journey.organizationId)}'`);
        assert.equal(receipts, '5|5|4|5', 'One receipt and event per proof, four settled upload intents');
        assert.equal(t.sql(db, 'SELECT count(*) FROM proof_capture_actions'), '5');
        assert.equal(t.sql(db, 'SELECT count(*) FROM proof_upload_intents'), '4');
      }
      const signature = sameJobs ? signatureDigest(t, db, journey) : undefined;
      if (correctStops) assertCorrectedDestinations(t, db, journey);
      const history = sameJobs ? historySnapshot(t, db) : undefined;
      t.dump(dump);
      assert.ok(statSync(dump).size > 0);
      console.log('PASS PostgreSQL dump and independent copies of ' + source.files.length + ' original proof file(s) captured.');
      return { ...source, signature, history, foreignToken: foreign.accessToken, foreignOrg, sourceSystem: t.id };
    }, { reviewedRoad: sameJobs, candidateOptimizer: sameJobs });
    for (const file of evidence.files) {
      if (process.env.FLEET_RETAIN_FIXTURES === '1') {
        // The source stack has stopped. In retain mode the originals stay
        // on disk, but no backup may alias an original file.
        const original = statSync(file.primaryFile), copy = statSync(file.backup);
        assert.ok(original.dev !== copy.dev || original.ino !== copy.ino);
      } else {
        assert.equal(existsSync(file.primaryFile), false, 'Source storage must have been torn down before recovery');
      }
    }

    await withFirstFleetLocalStack(async stack => {
      const t = recoveryTarget(stack, scratch);
      assert.notEqual(t.id, evidence.sourceSystem, 'Destination must be a different PostgreSQL cluster');
      const db = 'trovan6_audit_recovery_' + randomBytes(6).toString('hex');
      t.create(db);
      assert.equal(t.sql(db, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), '0');
      t.restore(db, dump);
      if (sameJobs) {
        assert.deepEqual(historySnapshot(t, db), evidence.history, 'Audit or membership history changed');
        assert.equal(t.sql(db, `SELECT count(*) FROM auth_sessions WHERE id='${uuid(evidence.sid)}'
          AND organization_id='${uuid(evidence.org)}' AND revoked_at IS NOT NULL`), '1');
        console.log('PASS restored complete audit and membership histories plus pre-backup revocation.');
        console.log('PASS five original proof action receipts and four settled intents matched after recovery.');
        assertRestoredJourneyBindings(t, db, evidence.journey, evidence.files);
        if (correctStops) {
          assertCorrectedDestinations(t, db, evidence.journey);
          console.log('PASS restored both original and corrected sources, pin coordinates, sequence, policies and visit identities.');
        }
        assert.equal(signatureDigest(t, db, evidence.journey), evidence.signature, 'Restored signature or stop binding changed');
        console.log('PASS original signature, metadata and stop binding recovered.');
      }
      const role = runtimeRole(t, db), storage = join(t.storageRoot, 'proof-recovery');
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
            assert.equal((await request(path, evidence.revokedToken)).status, 401);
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
          if (sameJobs) assert.equal((await request(file.url, evidence.revokedToken)).status, 401);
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
          if (sameJobs) assert.equal((await request(file.url, evidence.revokedToken)).status, 401);
          console.log('PASS restored proof: ' + file.stop + ' ' + file.name + ' ' + file.digest);
          if (sameJobs) console.log('FILE_BINDING ' + JSON.stringify({
            id: file.id, stop: file.stop, type: file.type, digest: file.digest, length: file.length,
          }));
        }
        if (sameJobs) await checkRestoredSummaries(request, own.accessToken, evidence);
      });
    });
    console.log('PASS different PostgreSQL cluster restored into an empty DB. Fresh DISPATCHER session confirmed in that database: expected missing-file error before copy, then HTTP 200 and original SHA-256/length.');
    console.log('PASS no session 401; real pre-backup dispatcher B session /auth/me 200 for its own organization, A proof 404 before and after object copy.');
    console.log('Local authenticated application + SQL dump + filesystem proof recovery only. Hosted R2, WorkOS and retention/RPO/RTO remain unverified.');
  } finally {
    if (process.env.FLEET_RETAIN_FIXTURES === '1') console.log('Retained isolated local recovery materials:', scratch);
    else rmSync(scratch, { recursive: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await run();
