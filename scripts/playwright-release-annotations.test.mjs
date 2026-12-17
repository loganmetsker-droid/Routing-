import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { load } from 'js-yaml';

const root = fileURLToPath(new URL('../', import.meta.url));

test('Playwright only publishes GitHub annotations in the opted-in synthetic CI job', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'trovan-browser-reporter-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  copyFileSync(join(root, 'playwright.config.ts'), join(fixture, 'playwright.config.ts'));
  mkdirSync(join(fixture, 'e2e'));
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
  writeFileSync(join(fixture, 'e2e/reporter.spec.ts'), `
    import { expect, test } from '@playwright/test';
    test('synthetic release annotation probe', () => expect('synthetic').toBe('fixture'));
  `);
  const fullCI = { GITHUB_ACTIONS: 'true', PLAYWRIGHT_GITHUB_ANNOTATIONS: 'true' };
  for (const [name, inputs, annotated] of [
    ['synthetic CI', fullCI, true],
    ['normal CI without opt-in', { GITHUB_ACTIONS: 'true' }, false],
    ['local with opt-in', { PLAYWRIGHT_GITHUB_ANNOTATIONS: 'true' }, false],
    ['hosted customer', { ...fullCI, TROVAN_REQUIRE_HOSTED_CUSTOMER_WORKOS: 'true' }, false],
    ['hosted staff', { ...fullCI, TROVAN_REQUIRE_HOSTED_STAFF_WORKOS: 'true' }, false],
  ]) {
    const result = spawnSync(process.execPath, [
      join(root, 'node_modules/@playwright/test/cli.js'), 'test', '--project=chromium', '--retries=0',
    ], {
      cwd: fixture, encoding: 'utf8', timeout: 15_000,
      env: { PATH: process.env.PATH, CI: 'true', PLAYWRIGHT_SKIP_WEBSERVER: 'true', ...inputs },
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /1 failed/);
    assert.match(output, /synthetic release annotation probe/);
    assert.equal(/^::error\s/m.test(output), annotated, name);
  }
});

test('release PR workflow opts in only for its full browser run and keeps main’s 90-minute budget', () => {
  const pr = load(readFileSync(join(root, '.github/workflows/ci-cd.yml'), 'utf8')).jobs['release-gate'];
  const promotion = load(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')).jobs.promote;
  assert.equal(pr['timeout-minutes'], 90);
  assert.deepEqual(pr.steps.filter(step => step.env?.PLAYWRIGHT_GITHUB_ANNOTATIONS === 'true').map(step => step.name),
    ['Run full Playwright suite']);
  assert.equal(pr.env?.PLAYWRIGHT_GITHUB_ANNOTATIONS, undefined);
  assert.equal(promotion.env?.PLAYWRIGHT_GITHUB_ANNOTATIONS, undefined);
  assert.ok(promotion.steps.every(step => step.env?.PLAYWRIGHT_GITHUB_ANNOTATIONS === undefined));
});

test('release CI runs three separate driver previews before the full suite and stops on the first failure', () => {
  const repo = load(readFileSync(join(root, '.github/workflows/ci-cd.yml'), 'utf8'));
  const steps = repo.jobs['release-gate'].steps;
  const index = steps.findIndex(step => step.name === 'Run isolated driver browser gate');
  const fullIndex = steps.findIndex(step => step.name === 'Run full Playwright suite');
  assert.ok(index >= 0 && fullIndex > index);
  assert.equal(steps[index].if, undefined);
  assert.equal(steps[index]['continue-on-error'], undefined);
  assert.equal(steps[fullIndex].if, undefined);
  assert.match(steps[fullIndex].run, /--retries=0/);
  for (const [failAt, expectedCalls] of [['0', 3], ['2', 2]]) {
    // Exercise the actual CI shell with only the nested Playwright command replaced.
    const command = `
      npm() {
        calls=$((calls + 1))
        printf '%s\\n' "$PLAYWRIGHT_BASE_URL|$PLAYWRIGHT_FRONTEND_PORT|$PLAYWRIGHT_MOCK_API_PORT|$PLAYWRIGHT_OUTPUT_DIR|$*"
        if [ "$calls" -eq "$DRIVER_FIXTURE_FAIL_AT" ]; then return 73; fi
      }
      calls=0
      ${steps[index].run}
    `;
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', command], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...steps[index].env, DRIVER_FIXTURE_FAIL_AT: failAt },
    });
    assert.ifError(result.error);
    assert.equal(result.status, failAt === '0' ? 0 : 73, result.stderr);
    const calls = result.stdout.trim().split('\n').map(line => line.split('|'));
    assert.equal(calls.length, expectedCalls);
    for (const column of [0, 1, 2, 3]) {
      assert.equal(new Set(calls.map(call => call[column])).size, expectedCalls);
    }
    for (const [i, [origin, frontend, mockApi, output, args]] of calls.entries()) {
      assert.equal(origin, `http://127.0.0.1:${frontend}`);
      assert.notEqual(frontend, mockApi);
      assert.equal(output, `.tmp/playwright/driver-gate-${i + 1}`);
      assert.equal(args, 'run test:e2e -- e2e/driver-mobile-detail.spec.ts e2e/driver-mobile-execution.spec.ts --project=chromium --workers=1 --retries=0');
    }
  }
});
