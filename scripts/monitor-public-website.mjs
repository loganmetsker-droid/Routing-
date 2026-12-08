import { pathToFileURL } from 'node:url';

const origin = 'https://trytrovan.com';
const securityPath = '/.well-known/security.txt';
const probes = [
  { path: '/', types: ['text/html'] },
  { path: '/api/marketing-leads/health', types: ['application/json'], limit: 4096, validate: (body) => {
    if (JSON.parse(body)?.status !== 'ready') throw new Error('lead intake did not report ready');
  } },
  { path: '/sitemap.xml', types: ['application/xml', 'text/xml'], limit: 1_048_576, validate: (body) => {
    if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<urlset(?:\s|>)/.test(body)) throw new Error('expected sitemap XML');
  } },
  { path: securityPath, types: ['text/plain'], limit: 16_384, validate: (body) => {
    if (!body.split(/\r?\n/).some(line => line.trim() === `Canonical: ${origin}${securityPath}`)) {
      throw new Error('missing expected Canonical record');
    }
  } },
];

async function readBounded(response, limit) {
  if (!response.body) return '';
  let bytes = 0;
  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('response exceeds the monitor limit');
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

async function inspect({ path, types, limit, validate }, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(new URL(path, origin), {
      method: 'GET', redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { path, ok: false, reason: 'request failed or timed out' };
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  let reason;
  if (response.status !== 200) reason = `unexpected HTTP ${response.status}`;
  else if (!types.includes(type)) reason = 'unexpected content type';
  else if (validate) {
    let body;
    try { body = await readBounded(response, limit); }
    catch { return { path, ok: false, reason: 'response body unavailable or too large' }; }
    try { validate(body); }
    catch {
      reason = 'response body did not pass the website contract';
    }
  }
  if (response.body && !response.bodyUsed) {
    await response.body.cancel().catch(() => {});
  }
  return reason ? { path, ok: false, reason } : { path, ok: true };
}

export async function inspectPublicWebsite(fetchImpl = fetch) {
  // No build metadata, app origin, authentication or webhook credentials are needed.
  const checks = await Promise.all(probes.map(probe => inspect(probe, fetchImpl)));
  return { ok: checks.every(check => check.ok), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspectPublicWebsite().then((result) => {
    // Do not emit redirect locations, response bodies, or request headers.
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }).catch(() => {
    console.error('Public website monitor could not complete.');
    process.exitCode = 1;
  });
}
