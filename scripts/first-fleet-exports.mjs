// Synthetic two-job fixture only. Match persisted IDs, never the optimizer's visit order.
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

export function assertProofQueue(stops, visits) {
  assert.equal(stops.length, visits.length);
  for (const visit of visits) {
    const stop = stops.find(s => s.id === visit.stopId);
    assert.ok(stop, 'Missing proof stop');
    assert.equal(stop.jobId, visit.jobId);
    assert.equal(stop.routeId, visit.routeId);
    assert.equal(stop.status, 'SERVICED');
    const summary = stop.proofStatus;
    assert.equal(summary.proofRequired, visit.signatureRequired);
    assert.equal(summary.signatureCaptured, visit.signatureRequired);
    assert.equal(summary.requiredProofComplete, true);
    assert.equal(summary.capturedCount, visit.signatureRequired ? 3 : 2);
    // Only scalar status indicators may leave the detail view.
    for (const [field, value] of Object.entries(summary)) {
      assert.match(field, /^(proofRequired|proofCaptured|signatureCaptured|bolCaptured|documentsCaptured|bolSkipped|documentsSkipped|requiredProofComplete|proofCount|capturedCount|skippedCount)$/);
      assert.ok(typeof value === 'boolean' || Number.isSafeInteger(value));
    }
  }
}

export function assertProofCsv(text, visits) {
  // This fixture has no multiline values. The exporter quotes every cell.
  const [header, ...rows] = text.trimEnd().split(/\r?\n/).map(line => {
    const cells = line.match(/"(?:[^"]|"")*"/g);
    assert.ok(cells && cells.length === 8 && cells.join(',') === line, 'Invalid proof CSV row');
    return cells.map(cell => cell.slice(1, -1).replaceAll('""', '"'));
  });
  assert.deepEqual(header, ['POD ID', 'Evidence status', 'Operational time', 'Customer', 'Driver', 'Route', 'Stop', 'Job']);
  assert.equal(rows.length, visits.length);
  for (const { stopId, jobId, routeId, signatureRequired } of visits) {
    const row = rows.find(r => r[0] === stopId);
    assert.ok(row, 'Missing exported proof row');
    assert.equal(row[7], jobId);
    assert.equal(row[5], routeId);
    assert.equal(row[1], signatureRequired ? 'Evidence complete' : 'Not required');
  }
}

export function assertReport(report, visits) {
  const routes = new Set(visits.map(r => r.routeId)).size;
  assert.equal(report.operations.totalRouteRuns, routes);
  assert.equal(report.workload.servicedStops, visits.length);
  assert.deepEqual(report.routeStatusBreakdown, routes ? [{ status: 'completed', count: routes }] : []);
}

export async function checkBrowserExports(page, { jobIds, visits, forbidden = [] }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  async function download(name) {
    const button = page.getByRole('button', { name: 'Export', exact: true });
    await expect(button).toBeEnabled();
    const [file] = await Promise.all([page.waitForEvent('download'), button.press('Enter')]);
    assert.equal(file.suggestedFilename(), name);
    assert.equal(await file.failure(), null);
    const chunks = [];
    for await (const chunk of await file.createReadStream()) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    for (const id of forbidden) assert.ok(!text.includes(id), 'Foreign identifier in ' + name);
    return text;
  }

  await page.goto('/jobs?layout=list');
  for (const id of jobIds) await expect(page.getByRole('checkbox', { name: 'Select job ' + id, exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select all visible jobs' }).press('Space');
  const jobs = JSON.parse(await download('trovan-jobs-export.json'));
  assert.deepEqual(jobs.map(job => job.id).sort(), [...jobIds].sort());
  for (const job of jobs) {
    const visit = visits.find(v => v.jobId === job.id);
    assert.equal(job.status, visit ? 'completed' : 'pending');
    assert.equal(job.assignedRouteId, visit?.routeId ?? null);
  }

  const [board] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/dispatch/board?proofStatus=true') && r.request().method() === 'GET'),
    page.goto('/pod'),
  ]);
  assert.equal(board.status(), 200);
  assertProofQueue((await board.json()).data.routeRunStops, visits);
  if (visits.length) await expect(page.getByRole('cell', { name: visits[0].jobId, exact: true })).toBeVisible();
  else await expect(page.getByText('No proof records found', { exact: true })).toBeVisible();
  assertProofCsv(await download('trovan-pod-records.csv'), visits);

  const [metrics] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/metrics/overview') && r.request().method() === 'GET'),
    page.goto('/analytics'),
  ]);
  assert.equal(metrics.status(), 200);
  const raw = (await metrics.json()).data;
  const report = JSON.parse(await download('trovan-analytics-overview.json'));
  assertReport(report, visits);
  assert.deepEqual(report.routeStatusBreakdown, raw.routeStatusBreakdown ?? raw.items);
  assert.deepEqual(report.exceptionStatusBreakdown, raw.exceptionStatusBreakdown);
  console.log('PASS keyboard exports matched ' + jobs.length + ' jobs and ' + visits.length + ' proof rows with correct route counts.');
}
