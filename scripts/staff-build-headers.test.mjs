import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../frontend');

test('staff build includes the Cloudflare anti-framing policy', async () => {
  const [customerHeaders, staffHeaders] = await Promise.all([
    readFile(path.join(frontendRoot, 'public/_headers'), 'utf8'),
    readFile(path.join(frontendRoot, 'dist-staff/_headers'), 'utf8'),
  ]);
  assert.equal(staffHeaders, customerHeaders);

  const rootRule = staffHeaders.split(/\r?\n\s*\r?\n/, 1)[0];
  assert.match(rootRule, /^\/\*/);
  assert.match(rootRule, /^\s+X-Frame-Options:\s*DENY\s*$/im);
  const csp = rootRule.split(/\r?\n/)
    .find((line) => /^\s+Content-Security-Policy:/i.test(line));
  assert.ok(csp, 'staff root rule must include Content-Security-Policy');
  assert.match(`;${csp};`, /;\s*frame-ancestors\s+'none'\s*;/i);
});
