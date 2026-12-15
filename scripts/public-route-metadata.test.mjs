import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';
import { publicRouteShells } from './public-route-metadata.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const source = read('../frontend/index.html').replace('%VITE_RELEASE_SHA%', 'a'.repeat(40))
  .replace('/src/main.tsx', '/assets/index-reviewed.js');
const catalog = JSON.parse(read('../frontend/src/pages/public-site/publicSeo.json'));
const expected = {
  ...catalog,
  '/support': { title: 'Test & "support"', description: '<Test> > support' },
};

function fixture(t) {
  const distRoot = mkdtempSync(join(tmpdir(), 'trovan-raw-metadata-'));
  t.after(() => rmSync(distRoot, { recursive: true, force: true }));
  writeFileSync(join(distRoot, 'index.html'), source);
  return { distRoot, catalog: expected };
}

test('writes the approved route shells, not private application routes, and preserves the same JS and SHA', (t) => {
  const cfg = fixture(t);
  assert.throws(() => publicRouteShells({ ...cfg, verify: true }), /Raw HTML does not match|ENOENT/);
  assert.equal(publicRouteShells(cfg), 23);
  assert.equal(publicRouteShells({ ...cfg, verify: true }), 23);
  const login = readFileSync(join(cfg.distRoot, 'login.html'), 'utf8');
  assert.match(login, /<title>Sign in \| Trovan<\/title>/);
  assert.match(login, /name="robots" content="noindex, nofollow"/);
  assert.match(login, /rel="canonical" href="https:\/\/trytrovan\.com\/login"/);
  assert.match(login, /meta name="trovan-release-sha" content="a{40}"/);
  assert.match(login, /src="\/assets\/index-reviewed\.js"/);
  assert.doesNotMatch(login, /pilot-planner-preview-768\.webp/);
  assert.doesNotMatch(login, /From depot|mailto:/);
  assert.match(login, /JavaScript is required to sign in/);
  const home = readFileSync(join(cfg.distRoot, 'index.html'), 'utf8');
  assert.match(home, /<h1>From depot to doorstep\.<\/h1>/);
  assert.match(home, /href="\/pricing"/);
  assert.match(home, /href="mailto:sales@trytrovan.com"/);
  const support = readFileSync(join(cfg.distRoot, 'support.html'), 'utf8');
  assert.match(support, /<h1>Test &amp; &quot;support&quot;<\/h1>/);
  assert.match(support, /<title>Test &amp; &quot;support&quot;<\/title>/);
  assert.match(support, /&lt;Test&gt; &gt; support/);
  assert.ok(!readdirSync(cfg.distRoot).includes('dashboard.html'));
  assert.equal(publicRouteShells(cfg), 23, 'Repeated writes are safe');
  assert.equal(publicRouteShells({ ...cfg, verify: true }), 23);
});

test('rejects stale artifact content even if the visible title and canonical are right', (t) => {
  const cfg = fixture(t);
  publicRouteShells(cfg);
  const target = join(cfg.distRoot, 'login.html');
  writeFileSync(target, readFileSync(target, 'utf8').replace('index-reviewed.js', 'index-older.js'));
  assert.throws(() => publicRouteShells({ ...cfg, verify: true }), /exact application bundle for \/login/);
});

test('rejects invalid route names or ambiguous head tags without writing any extra shells', (t) => {
  const cfg = fixture(t);
  assert.throws(() => publicRouteShells({ ...cfg, catalog: { ...expected, 'https://not-a-route.test': expected['/'] } }), /Invalid route/);
  assert.deepEqual(readdirSync(cfg.distRoot), ['index.html']);
  writeFileSync(join(cfg.distRoot, 'index.html'), source.replace('</head>', '<title>Another</title></head>'));
  assert.throws(() => publicRouteShells(cfg), /exactly one title/);
  assert.deepEqual(readdirSync(cfg.distRoot), ['index.html']);
});

test('both release workflows verify the generated metadata before promoting an artifact', () => {
  const product = load(read('../.github/workflows/release.yml')).jobs.promote.steps;
  const ci = load(read('../.github/workflows/ci-cd.yml')).jobs['release-gate'].steps;
  const command = 'npm run verify:site-build';
  assert.ok(product.findIndex(step => step.run === command) > product.findIndex(step => step.name === 'Build exact frontend'));
  assert.ok(product.findIndex(step => step.run === command) < product.findIndex(step => step.name === 'Deploy customer Cloudflare assets'));
  assert.ok(ci.findIndex(step => step.run === command) > ci.findIndex(step => step.name === 'Build workspace'));
  assert.equal(JSON.parse(read('../frontend/package.json')).scripts.postbuild, 'node ../scripts/public-route-metadata.mjs --write');
});
