// Loaded ONLY by the local two-job harness in its own disposable API process.
// The immutable customer CSV is for 2030. Offset just the operational event
// clock; never change Date, database time, identity, session expiry or timers.
const assert = require('node:assert/strict');
const { join, basename, dirname } = require('node:path');
const { mock } = require('node:test');
const env = process.env;
assert.equal(env.NODE_ENV, 'test');
assert.equal(env.AUTH_PROVIDER, 'local-config');
assert.equal(env.HOST, '127.0.0.1');
assert.equal(env.DATABASE_HOST, '127.0.0.1');
assert.equal(env.STORAGE_MODE, 'local');
assert.match(env.DATABASE_NAME, /^trovan6_audit_fleet_[0-9a-f]+$/);
assert.match(basename(dirname(process.cwd())), /^trovan-first-fleet-[a-zA-Z0-9]{6}$/);
const epoch = Number(env.FLEET_LOCAL_TEST_EPOCH);
assert.ok(Number.isSafeInteger(epoch) && Math.abs(Date.now() - epoch) < 15 * 60_000);
const clock = require(join(__dirname, '../../backend/dist/backend/src/modules/dispatch/route-event-time.js'));
const scheduled = Date.parse('2030-01-02T14:30:00Z');
mock.method(clock, 'routeEventTime', () => new Date(scheduled + (Date.now() - epoch)));
