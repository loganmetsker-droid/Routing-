import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import test from 'node:test';
import { load } from 'js-yaml';
import { Server } from 'socket.io';
import { releaseWebSocketBinding } from './protected-staging-fetch.mjs';
import { runStagingSocketChecks } from './staging-socket-smoke.mjs';

const fixtureId = 'synthetic-access-id';
const fixtureSecret = 'synthetic-access-secret';
const fleet = 'synthetic-dispatcher';
const driver = 'synthetic-driver';
const bindings = (origin, other) => ({
  TROVAN_RELEASE_TARGET: 'staging',
  TROVAN_STAGING_ACCESS_ORIGINS: [origin, other].filter(Boolean).join(','),
  TROVAN_STAGING_ACCESS_CLIENT_ID: fixtureId,
  TROVAN_STAGING_ACCESS_CLIENT_SECRET: fixtureSecret,
});

test('rejects changed hostname, protocol, port, paths or embedded credentials before transport', () => {
  const origin = 'https://api.staging.example.test';
  for (const target of [
    'https://api.staging.example.test.attacker.invalid',
    'http://api.staging.example.test',
    'https://api.staging.example.test:8443',
    origin + '/tracking', origin + '?other=value',
    'https://user:secret@api.staging.example.test',
  ]) {
    assert.throws(() => releaseWebSocketBinding(target, bindings(origin)), /origin|credential/i);
  }
  assert.throws(() => releaseWebSocketBinding(origin, { ...bindings(origin), TROVAN_RELEASE_TARGET: 'production' }),
    /only accepted for the explicit staging release target/);
  assert.deepEqual(releaseWebSocketBinding('http://127.0.0.1:5100', {}),
    { origin: 'http://127.0.0.1:5100', headers: undefined });
});

test('real TLS Socket.IO upgrades prove edge access, exact app events, and no redirect follow', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'trovan-smoke-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-days', '1', '-subj', '/CN=trovan-loopback-smoke',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = readFileSync(certPath, 'utf8');
  const tls = { key: readFileSync(keyPath), cert };
  const defaultCas = getCACertificates('default');
  t.after(() => setDefaultCACertificates(defaultCas));

  let redirectedUpgrades = 0;
  const redirectTarget = createServer(tls);
  redirectTarget.on('upgrade', (_request, socket) => { redirectedUpgrades++; socket.destroy(); });
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve('https://127.0.0.1:' + server.address().port)));
  const redirectOrigin = await listen(redirectTarget);
  t.after(() => new Promise((resolve) => redirectTarget.close(resolve)));

  let mode = 'normal';
  const observed = [];
  const originServer = createServer(tls);
  const io = new Server(originServer, { transports: ['websocket'], allowRequest(req, cb) {
    const credentialsCorrect =
      req.headers['cf-access-client-id'] === fixtureId &&
      req.headers['cf-access-client-secret'] === fixtureSecret &&
      req.headers.authorization === undefined &&
      !req.url.includes(fleet) && !req.url.includes(driver);
    observed.push(credentialsCorrect);
    cb(null, credentialsCorrect);
  } });
  const engineUpgrade = originServer.listeners('upgrade')[0];
  originServer.removeListener('upgrade', engineUpgrade);
  originServer.on('upgrade', (req, socket, head) => {
    if (mode === 'redirect') return socket.end(
      'HTTP/1.1 302 Found\r\nLocation: wss' + redirectOrigin.slice(5) + '/socket.io/\r\nConnection: close\r\n\r\n');
    engineUpgrade(req, socket, head);
  });
  for (const [namespace, room, denial] of [
    ['dispatch', 'routes', 'Fleet dispatch access required'],
    ['tracking', 'locations', 'Fleet tracking access required'],
  ]) {
    io.of('/' + namespace).on('connection', (socket) => {
      const token = socket.handshake.auth.token;
      if (!token) {
        socket.emit('error', { message: 'Unauthorized socket connection' });
        socket.disconnect(true);
        return;
      }
      socket.on('subscribe:' + room, () => {
        if (token === driver && mode !== 'bad-grant') return socket.emit('error', { message: denial });
        socket.emit('subscribed', { room: mode === 'wrong-room' ? 'another' : room, secret: 'do-not-log-me' });
      });
    });
  }
  const origin = await listen(originServer);
  t.after(() => io.close());
  const settings = { backendUrl: origin, authToken: fleet, driverAuthToken: driver, env: bindings(origin, redirectOrigin), deadlineMs: 1_200 };
  // A valid edge token must never bypass HTTPS certificate validation.
  const untrusted = await runStagingSocketChecks(settings);
  assert.ok(untrusted.every(({ status }) => status === 'fail'));
  assert.deepEqual(observed, []);
  setDefaultCACertificates([...defaultCas, cert]);
  const successful = await runStagingSocketChecks(settings);
  assert.deepEqual(successful.map(({ name, status }) => [name, status]), [
    ['socket:dispatch:fleet-session', 'pass'], ['socket:dispatch:driver-denied', 'pass'], ['socket:dispatch:no-app-session', 'pass'],
    ['socket:tracking:fleet-session', 'pass'], ['socket:tracking:driver-denied', 'pass'], ['socket:tracking:no-app-session', 'pass'],
  ]);
  assert.deepEqual(observed, Array(6).fill(true));
  assert.doesNotMatch(JSON.stringify(successful), /synthetic|do-not-log-me/);

  mode = 'bad-grant';
  const overpermission = await runStagingSocketChecks(settings);
  assert.ok(overpermission.filter(({ name }) => name.endsWith('driver-denied')).every(({ status }) => status === 'fail'));
  mode = 'wrong-room';
  const wrongRoom = await runStagingSocketChecks(settings);
  assert.ok(wrongRoom.filter(({ name }) => name.endsWith('fleet-session')).every(({ status }) => status === 'fail'));
  mode = 'redirect';
  const redirect = await runStagingSocketChecks(settings);
  assert.ok(redirect.every(({ status, reason }) => status === 'fail' && /upgrade/.test(reason)));
  assert.equal(redirectedUpgrades, 0);
});

test('release uses one staging origin and enables only cookie-based browser transport there', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const steps = load(read('../.github/workflows/release.yml')).jobs.promote.steps;
  const build = steps.find(({ name }) => name === 'Build exact frontend');
  const smoke = steps.find(({ name }) => name === 'Run strict staging smoke');
  assert.equal(smoke.env.STAGING_BACKEND_URL, build.env.VITE_API_URL);
  assert.match(build.env.VITE_WS_URL, /inputs.target == 'staging' && vars.BACKEND_URL \|\| vars.WEBSOCKET_URL/);
  assert.match(build.env.VITE_WS_WITH_CREDENTIALS, /inputs.target == 'staging'/);
  assert.doesNotMatch(JSON.stringify(build.env), /TROVAN_STAGING_ACCESS_CLIENT_/);
  const browser = read('../frontend/src/services/socket.ts');
  assert.equal((browser.match(/withCredentials: SOCKET_WITH_CREDENTIALS/g) ?? []).length, 2);
  assert.doesNotMatch(browser, /CF-Access-Client|extraHeaders/);
  assert.match(read('./staging-smoke.mjs'), /await runStagingSocketChecks\(\{ backendUrl, authToken, driverAuthToken \}\)/);
});
