import { io, NodeWebSocket } from 'socket.io-client';
import { releaseWebSocketBinding } from './protected-staging-fetch.mjs';

const contracts = [
  { namespace: 'dispatch', room: 'routes', driverDenial: 'Fleet dispatch access required' },
  { namespace: 'tracking', room: 'locations', driverDenial: 'Fleet tracking access required' },
];

async function probe(binding, contract, scenario, token, deadlineMs) {
  const { namespace, room, driverDenial } = contract;
  const name = `socket:${namespace}:${scenario}`;
  if (scenario !== 'no-app-session' && !token) {
    return { name, status: 'fail', reason: 'Required synthetic Trovan session missing' };
  }
  return new Promise((resolve) => {
    // The Node transport supports request headers and leaves redirects off.
    // Browser/native clients do not reliably support these upgrade headers.
    const socket = io(`${binding.origin}/${namespace}`, {
      auth: token ? { token } : {},
      extraHeaders: binding.headers,
      transports: [NodeWebSocket],
      rejectUnauthorized: true,
      forceNew: true,
      autoConnect: false,
      reconnection: false,
      timeout: deadlineMs,
    });
    let finished = false;
    const done = (status, details) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      socket.removeAllListeners();
      socket.disconnect();
      resolve({ name, status, ...details });
    };
    const deadline = setTimeout(() => done('fail', { reason: 'Socket proof timed out' }), deadlineMs);
    socket.once('connect', () => {
      if (scenario !== 'no-app-session') socket.emit(`subscribe:${room}`);
    });
    socket.once('subscribed', (body) => {
      if (scenario === 'fleet-session' && body?.room === room) {
        done('pass', { event: 'subscribed', room });
      } else {
        done('fail', { reason: 'Unexpected subscription grant or room' });
      }
    });
    socket.once('error', (body) => {
      const expected = scenario === 'driver-denied' ? driverDenial : 'Unauthorized socket connection';
      if (scenario !== 'fleet-session' && body?.message === expected) {
        done('pass', { event: 'application-denial' });
      } else {
        done('fail', { reason: 'Unexpected Trovan socket response' });
      }
    });
    // An HTTP rejection, transport failure or timeout is not proof that the
    // caller actually reached Trovan's application authorization checks.
    socket.once('connect_error', () => done('fail', { reason: 'WebSocket upgrade or namespace connection failed' }));
    socket.once('disconnect', () => done('fail', { reason: 'Socket closed before the expected Trovan event' }));
    socket.connect();
  });
}

export async function runStagingSocketChecks({
  backendUrl, authToken, driverAuthToken, env = process.env, deadlineMs = 7_000,
}) {
  const binding = releaseWebSocketBinding(backendUrl, env);
  const results = [];
  for (const contract of contracts) {
    results.push(await probe(binding, contract, 'fleet-session', authToken, deadlineMs));
    results.push(await probe(binding, contract, 'driver-denied', driverAuthToken, deadlineMs));
    results.push(await probe(binding, contract, 'no-app-session', '', deadlineMs));
  }
  return results;
}
