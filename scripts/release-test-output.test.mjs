import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const captureSpecs = [
  'e2e/assisted-billing-regression.spec.ts',
  'e2e/packet-ui-captures.spec.ts',
  'e2e/public-tracking-lifetime.spec.ts',
  'e2e/settings-session-recovery.spec.ts',
  'e2e/workos-local-security.spec.ts',
];

test('browser captures do not write generated files into release audit docs', () => {
  for (const spec of captureSpecs) {
    const source = readFileSync(new URL(`../${spec}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /docs\/audits|['"]docs['"]\s*,\s*['"]audits['"]/, spec);
  }
});
