'use strict';

const { createServer, request: requestUpstream } = require('node:http');
const { isIP } = require('node:net');

const callbackPort = 20242;
const boundaryHeader = 'x-trovan-staging-callback';
const callbackPaths = Object.freeze({
  workos: '/api/auth/workos/webhook',
  stripe: '/api/subscriptions/webhook',
  postmark: '/api/marketing-leads/postmark/bounces',
});
const rules = new Map([
  [callbackPaths.workos, { credential: 'workos-signature', headerLimit: 256, bytes: 65_536 }],
  [callbackPaths.stripe, { credential: 'stripe-signature', headerLimit: 2_048, bytes: 102_400 }],
  [callbackPaths.postmark, { credential: 'authorization', headerLimit: 1_024, bytes: 102_400 }],
]);

function callbackOrigin(value, protectedOrigins = []) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || value !== url.origin || url.port ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname) || isIP(url.hostname) ||
        protectedOrigins.some(other => new URL(other).hostname === url.hostname)) {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw new Error('STAGE_CALLBACK_ORIGIN_REJECTED');
  }
}

function send(response, status, source = 'relay') {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(status, {
    [boundaryHeader]: source,
    'Cache-Control': 'no-store',
    'Content-Length': '0',
    ...(status === 405 ? { Allow: 'POST' } : {}),
    ...(source === 'relay' ? { Connection: 'close' } : {}),
  });
  response.end();
}

function forward(body, route, headers, apiPort, timeoutMs, downstream) {
  return new Promise((resolve, reject) => {
    // No request input can change the loopback origin, method or allowed path.
    const upstream = requestUpstream({
      hostname: '127.0.0.1', port: apiPort, path: route, method: 'POST', headers, agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, reply => {
      const status = reply.statusCode;
      reply.destroy();
      resolve(status);
    });
    const onClose = () => upstream.destroy();
    downstream.once('close', onClose);
    upstream.once('close', () => downstream.removeListener('close', onClose));
    upstream.once('error', reject);
    upstream.end(body);
  });
}

function createCallbackRelay({ origin, apiPort, timeoutMs = 10_000 }) {
  const hostname = new URL(callbackOrigin(origin)).hostname;
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65_535 || [20241, callbackPort].includes(apiPort)) {
    throw new Error('STAGE_CALLBACK_PORT_REJECTED');
  }
  let active = 0;
  const server = createServer({
    maxHeaderSize: 8_192, requestTimeout: 8_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000,
  }, async (incoming, outgoing) => {
    const rule = rules.get(incoming.url);
    const headers = incoming.headersDistinct;
    if (headers.host?.length !== 1 || headers.host[0] !== hostname || !rule) return send(outgoing, 404);
    if (incoming.method !== 'POST') return send(outgoing, 405);
    if (headers['content-type']?.length !== 1 ||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type'][0]) ||
        (headers['content-encoding'] && (headers['content-encoding'].length !== 1 ||
          headers['content-encoding'][0].toLowerCase() !== 'identity'))) return send(outgoing, 415);

    const credential = headers[rule.credential];
    if (!credential) return send(outgoing, 401);
    if (credential.length !== 1 || !credential[0] || credential[0].length > rule.headerLimit ||
        (rule.credential === 'authorization' && !/^Basic [A-Za-z0-9+/=]+$/i.test(credential[0]))) {
      return send(outgoing, 400);
    }
    const declared = headers['content-length'];
    if (declared && (declared.length !== 1 || !/^\d+$/.test(declared[0]))) return send(outgoing, 400);
    if (declared && Number(declared[0]) > rule.bytes) return send(outgoing, 413);
    if (active >= 8) return send(outgoing, 503);
    active++;
    let bodyTimer = setTimeout(() => incoming.destroy(), 8_000);
    try {
      let received = 0;
      const chunks = [];
      for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > rule.bytes) return send(outgoing, 413);
        chunks.push(chunk);
      }
      clearTimeout(bodyTimer);
      bodyTimer = null;
      if (!received || (declared && Number(declared[0]) !== received)) return send(outgoing, 400);
      const status = await forward(Buffer.concat(chunks, received), incoming.url, {
        'Content-Type': headers['content-type'][0], 'Content-Length': received,
        [rule.credential]: credential[0],
      }, apiPort, timeoutMs, outgoing);
      // Postmark requires exactly 200 for success. Preserve retry/error statuses
      // but never reflect response content, headers, cookies, or redirects.
      if (status >= 200 && status < 300) return send(outgoing, 200, 'upstream');
      if (status >= 400 && status <= 599) return send(outgoing, status, 'upstream');
      return send(outgoing, 502);
    } catch {
      return send(outgoing, 502);
    } finally {
      clearTimeout(bodyTimer);
      active--;
    }
  });
  server.maxConnections = 32;
  server.keepAliveTimeout = 3_000;
  server.on('checkContinue', (_incoming, outgoing) => send(outgoing, 417));
  return server;
}

module.exports = { callbackOrigin, callbackPaths, callbackPort, boundaryHeader, createCallbackRelay };

if (require.main === module) {
  try {
    const server = createCallbackRelay({
      origin: process.env.TROVAN_STAGING_CALLBACK_ORIGIN,
      apiPort: Number(process.env.STAGE_API_LOOPBACK_PORT),
    });
    server.once('error', () => { console.error('STAGE_CALLBACK_LISTEN_FAILED'); process.exitCode = 1; });
    server.listen(callbackPort, '127.0.0.1');
    const stop = () => { server.close(); server.closeAllConnections(); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch {
    console.error('STAGE_CALLBACK_CONFIG_REJECTED');
    process.exitCode = 1;
  }
}
