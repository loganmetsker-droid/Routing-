import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createPlaywrightPreviewPlan, writePlaywrightPreviewMetadata, isExpectedMock } from './playwright-preview-plan.mjs';

const rootDir = resolve('/tmp', 'trovan-preview-plan-contract');

test('a 200 SPA fallback or unrelated healthy API cannot satisfy the mock readiness check', async () => {
  assert.equal(await isExpectedMock(new Response('<html>Staff</html>')), false);
  assert.equal(await isExpectedMock(Response.json({ status: 'ok' })), false);
  assert.equal(await isExpectedMock(Response.json({ status: 'ok', mode: 'mock-preview' }, { status: 503 })), false);
  assert.equal(await isExpectedMock(Response.json({ status: 'ok', mode: 'mock-preview' })), true);
});

test('Playwright build and server share an ignored output distinct from production dist', () => {
  const plan = createPlaywrightPreviewPlan(rootDir, '5185', '127.0.0.1');
  const expected = resolve(rootDir, 'frontend', '.tmp', 'playwright-preview-5185');
  assert.equal(plan.outDir, expected);
  assert.notEqual(plan.outDir, resolve(rootDir, 'frontend', 'dist'));
  assert.equal(plan.buildArgs[plan.buildArgs.indexOf('--outDir') + 1], expected);
  assert.equal(plan.previewArgs[plan.previewArgs.indexOf('--outDir') + 1], expected);
  assert.equal(plan.previewArgs[plan.previewArgs.indexOf('--port') + 1], '5185');
  assert.notEqual(
    createPlaywrightPreviewPlan(rootDir, '5186', '127.0.0.1').outDir,
    plan.outDir,
  );
});

test('invalid ports cannot select an unsafe preview output path', () => {
  for (const port of ['', '0', '65536', '../dist', '5185/../../dist', '-1', '5185.1']) {
    assert.throws(() => createPlaywrightPreviewPlan(rootDir, port, '127.0.0.1'),
      /valid TCP port/);
  }
});

test('preview metadata produces the route-specific HTML without touching production dist', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'trovan-preview-metadata-'));
  try {
    const plan = createPlaywrightPreviewPlan(root, '5185', '127.0.0.1');
    const production = resolve(root, 'frontend', 'dist');
    mkdirSync(plan.outDir, { recursive: true });
    mkdirSync(production, { recursive: true });
    const marker = resolve(production, 'index.html');
    writeFileSync(marker, 'production must remain unchanged');
    copyFileSync(new URL('../frontend/index.html', import.meta.url), resolve(plan.outDir, 'index.html'));
    assert.ok(writePlaywrightPreviewMetadata(plan) > 1);
    assert.match(readFileSync(resolve(plan.outDir, 'testimonials.html'), 'utf8'), /<title>TryTrovan Operator Scenarios/);
    assert.equal(readFileSync(marker, 'utf8'), 'production must remain unchanged');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the synthetic-auth preview rejects public or wildcard binds and canonicalizes localhost', () => {
  for (const host of ['0.0.0.0', '::', '192.0.2.20', 'staging.example.invalid', 'localhost.example.invalid']) {
    assert.throws(() => createPlaywrightPreviewPlan(rootDir, '5185', host), /loopback/);
  }
  const plan = createPlaywrightPreviewPlan(rootDir, '5185', 'localhost');
  assert.equal(plan.host, '127.0.0.1');
  assert.equal(plan.previewArgs[plan.previewArgs.indexOf('--host') + 1], '127.0.0.1');
});
