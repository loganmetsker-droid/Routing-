import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('mock preview keeps REST routes but has no anonymous stream', async (t) => {
  const port = await availablePort();
  const child = spawn(process.execPath, ['scripts/mock-preview-api.mjs'], {
    env: { ...process.env, MOCK_API_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  t.after(async () => {
    const exit = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
    child.kill('SIGTERM');
    await Promise.race([exit, delay(2_000, undefined, { ref: false })]);
  });

  const base = `http://127.0.0.1:${port}`;
  let health;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null) throw new Error(`Mock preview exited: ${stderr}`);
    try {
      health = await fetch(`${base}/health`);
      break;
    } catch {
      await delay(50);
    }
  }
  assert.ok(health, `Mock preview did not start: ${stderr}`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'mock-preview');
  assert.match(stdout, new RegExp('Bound mock preview API to http://127\\.0\\.0\\.1:' + port + '\\b'));

  const abort = new AbortController();
  try {
    const stream = await fetch(`${base}/stream-route`, { signal: abort.signal });
    assert.equal(stream.status, 404);
  } finally {
    abort.abort();
  }

  const created = await fetch(`${base}/api/drivers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'Preview', lastName: 'Driver' }),
  });
  assert.equal(created.status, 201);
  const driverId = (await created.json()).driver.id;

  const drivers = await fetch(`${base}/api/drivers`);
  assert.equal(drivers.status, 200);
  assert.ok((await drivers.json()).drivers.some((driver) => driver.id === driverId));
});
