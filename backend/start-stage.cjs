'use strict';

const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { migrationTransport, runStagingPreflight, stagingPreflightTarget } = require('./run-migration');
const { callbackOrigin, callbackPort } = require('./stage-callbacks.cjs');

const safeFlags = {
  ALLOW_LOCAL_AUTH: 'false',
  DB_SSL_ALLOW_SELF_SIGNED: 'false',
  SELF_SERVE_BILLING_ENABLED: 'false',
  SMS_NOTIFICATIONS_ENABLED: 'false',
  TYPEORM_SYNCHRONIZE: 'false',
};

function readConfig(env) {
  const phase = env.TROVAN_STAGE_PHASE ?? 'bootstrap';
  const port = Number(env.PORT ?? '3000');
  if (env.TROVAN_DEPLOYMENT_ENV !== 'staging' || env.NODE_ENV !== 'production' ||
      !['bootstrap', 'serve'].includes(phase) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('STAGE_START_CONFIG_REJECTED');
  }
  for (const [key, value] of Object.entries(safeFlags)) {
    if (env[key] !== undefined && env[key] !== value) throw new Error('STAGE_START_UNSAFE_FLAGS');
  }
  // Bootstrap uses the same target guard as the read-only catalog probe. The
  // serving phase must also verify the target and TLS policy, but not require an
  // empty schema after an owner separately authorizes the migration.
  stagingPreflightTarget(env);
  try {
    if (migrationTransport(env, 'production').ssl?.rejectUnauthorized !== true) throw new Error();
  } catch {
    throw new Error('STAGING_DB_TLS_REJECTED');
  }
  if (phase === 'bootstrap') return { phase, port };

  if ([20241, callbackPort].includes(port)) throw new Error('STAGE_CALLBACK_PORT_REJECTED');
  const tunnelToken = env.TUNNEL_TOKEN?.trim();
  if (!tunnelToken || /\s/.test(tunnelToken)) throw new Error('STAGE_CONNECTOR_TOKEN_MISSING');
  const apiEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('TUNNEL_')));
  return {
    phase, port,
    apiEnv: { ...apiEnv, ...safeFlags, PORT: String(port) },
    callbackEnv: {
      TROVAN_STAGING_CALLBACK_ORIGIN: callbackOrigin(env.TROVAN_STAGING_CALLBACK_ORIGIN),
      STAGE_API_LOOPBACK_PORT: String(port),
    },
    // Avoid passing database, auth and provider credentials to the connector.
    // Process environment separation is not an OS security boundary.
    connectorEnv: { HOME: '/tmp', TUNNEL_TOKEN: tunnelToken },
  };
}

async function startBootstrap(config, env) {
  const receipt = await runStagingPreflight(env);
  // No API routes, provider login, workers, or connector exist in this phase.
  const server = createServer((request, response) => {
    const status = request.method !== 'GET' ? 405
      : request.url === '/health' ? 200
        : request.url === '/api/health/readiness' ? 503 : 404;
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(status === 200 ? { status: 'ok', phase: 'bootstrap' }
      : { status: status === 503 ? 'bootstrap-not-serving' : 'unavailable' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '0.0.0.0', resolve);
  });
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log(JSON.stringify({ phase: 'bootstrap', ...receipt }));
}

function supervise(specs, signalSource = process, spawnChild = spawn) {
  return new Promise(resolve => {
    const children = new Set();
    let shuttingDown = false;
    let deadline;
    let exitCode = 0;
    const onStop = () => stop(0);
    function finish() {
      if (!shuttingDown || children.size !== 0) return;
      clearTimeout(deadline);
      signalSource.removeListener('SIGTERM', onStop);
      signalSource.removeListener('SIGINT', onStop);
      resolve(exitCode);
    }
    function stop(status) {
      if (shuttingDown) return;
      shuttingDown = true;
      exitCode = status;
      for (const child of children) child.kill('SIGTERM');
      deadline = setTimeout(() => {
        for (const child of children) child.kill('SIGKILL');
      }, 6_000);
      deadline.unref();
      finish();
    }
    signalSource.once('SIGTERM', onStop);
    signalSource.once('SIGINT', onStop);
    for (const [command, args, env] of specs) {
      let child;
      try { child = spawnChild(command, args, { env, stdio: 'inherit', shell: false }); }
      catch { stop(1); break; }
      children.add(child);
      const ended = () => {
        if (!children.delete(child)) return;
        stop(1);
        finish();
      };
      child.once('exit', ended);
      child.once('error', ended);
    }
  });
}

async function main(env = process.env) {
  const config = readConfig(env);
  if (config.phase === 'bootstrap') return startBootstrap(config, env);
  const code = await supervise([
    [process.execPath, ['dist/backend/src/main.js'], config.apiEnv],
    [process.execPath, ['stage-callbacks.cjs'], config.callbackEnv],
    ['/usr/local/bin/cloudflared', [
      'tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:20241', '--protocol', 'http2', 'run',
    ], config.connectorEnv],
  ]);
  if (code !== 0) throw new Error('STAGE_CHILD_EXITED');
}

module.exports = { readConfig, supervise };

if (require.main === module) {
  main().catch(error => {
    const code = /^(?:STAGE|STAGING_DB)_[A-Z_]+$/.test(error?.message) ? error.message : 'STAGE_START_FAILED';
    console.error(JSON.stringify({ ok: false, error: code }));
    process.exitCode = 1;
  });
}
