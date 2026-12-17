import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const url = new URL(process.env.DATABASE_URL || 'http://invalid');
if (!['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/trovan6_audit_[a-z0-9_]+$/.test(url.pathname) ||
    process.env.CONFIRM_ISOLATED_MIGRATION_TEST !== 'true') {
  throw new Error('Requires an explicitly confirmed loopback trovan6_audit_* database');
}
const require = createRequire(resolve('backend/package.json'));
const { createTypeOrmDataSource } = require(resolve('backend/run-migration.js'));
const db = createTypeOrmDataSource();
const id = randomUUID();
try {
  await db.initialize();
  assert.equal(await db.showMigrations(), false, 'Run the complete migration chain first');
  const latest = await db.query('SELECT name FROM migrations ORDER BY timestamp DESC LIMIT 1');
  assert.equal(latest[0].name, 'AddJobRevision1790034000000');
  await db.query(`INSERT INTO jobs(id,customer_name,pickup_address,delivery_address,time_window_start,time_window_end,notes)
    VALUES($1,'Migration fixture','Fixture origin','Fixture destination','2026-09-22T08:00:00Z','2026-09-22T10:00:00Z','Preserve this business data')`, [id]);
  const before = (await db.query('SELECT to_jsonb(jobs) - \'revision\' AS data, revision FROM jobs WHERE id=$1', [id]))[0];
  assert.equal(before.revision, 1);
  await db.query('UPDATE jobs SET revision=7 WHERE id=$1', [id]);
  await db.undoLastMigration({ transaction: 'all' });
  assert.equal((await db.query("SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name='revision'"))[0].count, 0);
  assert.deepEqual((await db.query('SELECT to_jsonb(jobs) AS data FROM jobs WHERE id=$1', [id]))[0].data, before.data);
  const applied = await db.runMigrations({ transaction: 'all' });
  assert.deepEqual(applied.map(m => m.name), ['AddJobRevision1790034000000']);
  const after = (await db.query('SELECT to_jsonb(jobs) - \'revision\' AS data, revision FROM jobs WHERE id=$1', [id]))[0];
  assert.deepEqual(after.data, before.data);
  assert.equal(after.revision, 1, 'Down/up resets revision history; never rollback with active clients');
  assert.deepEqual(await db.runMigrations({ transaction: 'all' }), []);
  console.log('PASS: rollback/reapply preserves business fields; existing rows default to revision 1; repeat migration is a no-op.');
  console.log('Operational constraint: down/up resets revision counters. Stop writers and invalidate stale edit sessions before rollback/reapplication.');
} finally {
  if (db.isInitialized) {
    await db.query('DELETE FROM jobs WHERE id=$1', [id]);
    await db.destroy();
  }
}
