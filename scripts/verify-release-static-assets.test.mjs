import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  inventoryCodeAssets,
  verifyDeployedCodeAssets,
} from './verify-release-static-assets.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'trovan-release-static-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const customerDir = join(root, 'customer');
  const staffDir = join(root, 'staff');
  mkdirSync(join(customerDir, 'assets', 'nested'), { recursive: true });
  mkdirSync(join(staffDir, 'assets'), { recursive: true });
  writeFileSync(join(customerDir, 'assets', 'index.js'), 'customer bundle');
  writeFileSync(join(customerDir, 'assets', 'index.css'), 'customer styles');
  writeFileSync(join(customerDir, 'assets', 'nested', 'lazy.js'), 'lazy customer bundle');
  writeFileSync(join(staffDir, 'assets', 'index.js'), 'staff bundle');
  const releaseSha = 'a'.repeat(40);
  const customerHtml = `<html><head><meta name="trovan-release-sha" content="${releaseSha}"><script src="/assets/index.js"></script></head></html>`;
  const staffHtml = `<html><head><meta name="trovan-release-sha" content="${releaseSha}"><script src="/assets/index.js"></script></head></html>`;
  writeFileSync(join(customerDir, 'index.html'), customerHtml);
  writeFileSync(join(staffDir, 'index.html'), staffHtml);
  const loginHtml = customerHtml.replace('</head>', '<title>Sign in</title><meta name="robots" content="noindex, nofollow"></head>');
  const downloadsHtml = customerHtml.replace('</head>', '<title>Downloads</title></head>');
  mkdirSync(join(customerDir, 'resources'));
  writeFileSync(join(customerDir, 'login.html'), loginHtml);
  writeFileSync(join(customerDir, 'resources', 'downloads.html'), downloadsHtml);
  const remote = new Map([
    ['customer.example/', customerHtml],
    ['staff.example/', staffHtml],
    ['customer.example/login', loginHtml],
    ['customer.example/resources/downloads', downloadsHtml],
    ['customer.example/assets/index.js', 'customer bundle'],
    ['customer.example/assets/index.css', 'customer styles'],
    ['customer.example/assets/nested/lazy.js', 'lazy customer bundle'],
    ['staff.example/assets/index.js', 'staff bundle'],
  ]);
  const requests = [];
  const fetchImpl = async (url) => {
    const key = `${url.host}${url.pathname}`;
    requests.push(key);
    const body = remote.get(key);
    return body === undefined ? new Response('not found', { status: 404 }) : new Response(body, {
      headers: { 'content-type': url.pathname.startsWith('/assets/') ? 'application/octet-stream' : 'text/html; charset=utf-8' },
    });
  };
  const options = {
    customerDir,
    staffDir,
    customerUrl: 'https://customer.example',
    staffUrl: 'https://staff.example',
    customerCatalog: {
      '/': { title: 'Home', description: 'Home summary' },
      '/login': { title: 'Sign in', description: 'Login summary' },
      '/resources/downloads': { title: 'Downloads', description: 'Download summary' },
    },
    fetchImpl,
    attempts: 1,
    retryDelayMs: 0,
  };
  return { customerDir, staffDir, customerHtml, staffHtml, loginHtml, downloadsHtml, remote, requests, options };
}

test('rejects same-SHA homepage fallbacks at the extensionless login and nested public routes', async (t) => {
  const { options, remote, customerHtml, loginHtml } = fixture(t);
  remote.set('customer.example/login', customerHtml);
  await assert.rejects(verifyDeployedCodeAssets(options), /customer login\.html.*exact build/);
  remote.set('customer.example/login', loginHtml);
  remote.set('customer.example/resources/downloads', customerHtml);
  await assert.rejects(verifyDeployedCodeAssets(options), /customer resources\/downloads\.html.*exact build/);
});

test('rejects changed customer or staff HTML even when the release SHA tag and expected bundles remain', async (t) => {
  const { options, remote } = fixture(t);
  const originalCustomer = remote.get('customer.example/');
  const originalStaff = remote.get('staff.example/');
  remote.set('customer.example/', originalCustomer.replace('/assets/index.js', '/assets/evilx.js'));
  await assert.rejects(verifyDeployedCodeAssets(options), /customer index\.html.*exact build/);
  remote.set('customer.example/', originalCustomer);
  remote.set('staff.example/', originalStaff.replace('/assets/index.js', '/assets/evilx.js'));
  await assert.rejects(verifyDeployedCodeAssets(options), /staff index\.html.*exact build/);
});

test('verifies both HTML entrypoints and every built JavaScript/CSS chunk on both origins', async (t) => {
  const { options, requests, customerHtml, staffHtml, loginHtml, downloadsHtml } = fixture(t);
  const hash = (body) => createHash('sha256').update(body).digest('hex');
  assert.deepEqual(await verifyDeployedCodeAssets(options), {
    ok: true,
    customerAssets: 3,
    staffAssets: 1,
    customerHtmlSha256: hash(customerHtml),
    customerHtmlRoutes: [
      { path: '/', sha256: hash(customerHtml) },
      { path: '/login', sha256: hash(loginHtml) },
      { path: '/resources/downloads', sha256: hash(downloadsHtml) },
    ],
    staffHtmlSha256: hash(staffHtml),
    verifiedBytes: 62 + [customerHtml, staffHtml, loginHtml, downloadsHtml].reduce((n, body) => n + Buffer.byteLength(body), 0),
  });
  assert.equal(requests.length, 8);
  assert.ok(requests.includes('customer.example/'));
  assert.ok(requests.includes('customer.example/login'));
  assert.ok(requests.includes('customer.example/resources/downloads'));
  assert.ok(!requests.some(path => path.endsWith('.html')));
  assert.ok(requests.includes('staff.example/'));
  assert.ok(requests.includes('customer.example/assets/nested/lazy.js'));
});

test('does not silently skip a cataloged route if its local output or the catalog is missing', async (t) => {
  const { options, customerDir, requests } = fixture(t);
  await assert.rejects(verifyDeployedCodeAssets({ ...options, customerCatalog: undefined }), /public metadata catalog/);
  await assert.rejects(verifyDeployedCodeAssets({ ...options, attempts: 0 }), /requires at least one attempt/);
  rmSync(join(customerDir, 'resources', 'downloads.html'));
  await assert.rejects(verifyDeployedCodeAssets(options), /downloads\.html/);
  assert.deepEqual(requests, []);
});

test('rejects a deployed HTML entrypoint with the wrong content type or a redirect', async (t) => {
  const { options, customerHtml } = fixture(t);
  const originalFetch = options.fetchImpl;
  options.fetchImpl = (url) => url.host === 'customer.example' && url.pathname === '/'
    ? Promise.resolve(new Response(customerHtml, { headers: { 'content-type': 'text/plain' } }))
    : originalFetch(url);
  await assert.rejects(verifyDeployedCodeAssets(options), /customer index\.html.*Content-Type must be text\/html/);
  options.fetchImpl = (url) => url.host === 'staff.example' && url.pathname === '/'
    ? Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://other.example/' } }))
    : originalFetch(url);
  await assert.rejects(verifyDeployedCodeAssets(options), /staff index\.html.*HTTP 302/);
});

test('rejects stale bytes even when the asset path and status match', async (t) => {
  const { options, remote } = fixture(t);
  remote.set('staff.example/assets/index.js', 'old bundle!!');
  await assert.rejects(
    verifyDeployedCodeAssets(options),
    /staff assets\/index\.js failed exact-build verification: bytes or SHA-256 do not match/,
  );
});

test('rejects missing assets and SPA HTML fallbacks', async (t) => {
  const { options, remote } = fixture(t);
  remote.delete('customer.example/assets/index.css');
  await assert.rejects(verifyDeployedCodeAssets(options), /customer assets\/index\.css.*HTTP 404/);
  remote.set('customer.example/assets/index.css', '<html>not the CSS</html>');
  await assert.rejects(verifyDeployedCodeAssets(options), /customer assets\/index\.css.*larger than the build asset/);
});

test('rejects oversized streamed responses and redirects', async (t) => {
  const { options } = fixture(t);
  const originalFetch = options.fetchImpl;
  options.fetchImpl = async (url) => url.pathname.endsWith('index.css')
    ? new Response('x'.repeat(1000))
    : originalFetch(url);
  await assert.rejects(verifyDeployedCodeAssets(options), /response is larger than the build asset/);
  options.fetchImpl = async () => new Response(null, { status: 302, headers: { Location: 'https://other.example/' } });
  await assert.rejects(verifyDeployedCodeAssets(options), /HTTP 302/);
});

test('retries a transient unavailable asset, then verifies the final bytes', async (t) => {
  const { options } = fixture(t);
  let first = true;
  const originalFetch = options.fetchImpl;
  options.fetchImpl = (url) => {
    if (first) {
      first = false;
      return Promise.resolve(new Response('unavailable', { status: 503 }));
    }
    return originalFetch(url);
  };
  options.attempts = 2;
  assert.equal((await verifyDeployedCodeAssets(options)).ok, true);
});

test('rejects non-HTTPS or credentialed origins and missing build assets', async (t) => {
  const { options, staffDir } = fixture(t);
  await assert.rejects(verifyDeployedCodeAssets({ ...options, customerUrl: 'http://customer.example' }), /HTTPS origin/);
  await assert.rejects(verifyDeployedCodeAssets({ ...options, staffUrl: 'https:\/\/user:pass@staff.example' }), /HTTPS origin/);
  rmSync(join(staffDir, 'assets', 'index.js'));
  assert.throws(() => inventoryCodeAssets(staffDir), /No JavaScript or CSS assets/);
});

test('release workflow runs byte verification after SHA convergence and retains its evidence', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
  assert.equal(scripts['release:verify-static-assets'], 'node scripts/verify-release-static-assets.mjs');
  assert.ok(workflow.indexOf('release:verify-identity') < workflow.indexOf('release:verify-static-assets'));
  assert.ok(workflow.indexOf('release:verify-static-assets') < workflow.indexOf('Run strict staging smoke'));
  assert.match(workflow, /Prove deployed HTML and frontend assets match the exact build/);
  assert.match(workflow, /RELEASE_ASSET_EVIDENCE_PATH: release-evidence\/static-assets\.json/);
});
