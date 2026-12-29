import assert from 'node:assert/strict';
import test from 'node:test';
import { postgresTestFailure, stopRetainedPostgis } from './first-fleet-local-stack.mjs';

test('a truncated Vitest tail does not hide hook timeouts or expose the fixture DSN', () => {
  const stderr = '\x1b[31mError: Hook timed out in 10000ms.\x1b[39m\n' +
    'postgresql://postgres:synthetic@127.0.0.1/local\n' + '    at beforeAll\n'.repeat(60);
  assert.ok(!stderr.slice(-450).includes('Hook timed out'));
  assert.equal(postgresTestFailure({ status: 1, stderr }), 'test hook timeout');
});

test('local PostgreSQL suite failures classify the cause without echoing raw test output', () => {
  for (const [partial, expected] of [
    [{ status: 1, stdout: 'Error: connect ECONNREFUSED 127.0.0.1:9999' }, 'connection refused'],
    [{ status: 1, stderr: 'No space left on device' }, 'disk full'],
    [{ status: 1, stderr: 'AssertionError: sensitive request data' }, 'assertion failure'],
    [{ status: 1, stderr: 'unexpected synthetic value' }, 'unclassified test failure'],
    [{ error: { code: 'ETIMEDOUT' }, stderr: 'assertionerror' }, 'suite process timeout'],
  ]) assert.equal(postgresTestFailure(partial), expected);
});

test('stop only the owned PostGIS container and require a clean exit before accepting recovery', () => {
  const id = 'a'.repeat(64);
  const calls = [];
  const docker = args => {
    calls.push(args);
    return args[0] === 'stop' ? id : 'false 0';
  };
  stopRetainedPostgis(docker, id);
  assert.deepEqual(calls, [['stop', '--timeout', '45', id],
    ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', id]]);
  assert.throws(() => stopRetainedPostgis(docker, 'other'), /container ID/);
  assert.equal(calls.length, 2);
  for (const state of ['true 0', 'false 137', 'false 1', '']) {
    assert.throws(() => stopRetainedPostgis(args => args[0] === 'stop' ? id : state, id), /clean shutdown/);
  }
});
