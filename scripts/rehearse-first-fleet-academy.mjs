import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { signIn } from './rehearse-first-fleet-import.mjs';

// This is not a hosted check. The stack creates its own loopback-only DB, Redis,
// API and workspace with no provider credentials. The refusal below is injected;
// the successful save and both fresh reads are NOT intercepted.
await withFirstFleetLocalStack(async (stack) => {
  const { api, checkDb } = stack;
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
  try {
    const writer = await signIn(browser, stack);
    const { page, organizationId } = writer;
    assert.match(organizationId, /^[a-f0-9-]{36}$/i);
    const progressUrl = api + '/api/onboarding/progress/start-here';
    const record = () => JSON.parse(checkDb(`SELECT coalesce(json_agg(json_build_object(
      'status',status,'score',score,'completed',completed_at IS NOT NULL,
      'sentEmail',welcome_email_sent_at IS NOT NULL OR next_step_email_sent_at IS NOT NULL)), '[]')
      FROM onboarding_progress WHERE module_key='start-here' AND organization_id='${organizationId}'::uuid;`));
    assert.deepEqual(record(), []);
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === api && url.pathname.startsWith('/api/onboarding/') && response.status() >= 400) {
        console.log('Onboarding response:', response.request().method(), url.pathname, response.status());
      }
    });
    await page.goto('/academy/start-here');
    await expect(page.getByRole('heading', { name: /Start here: own the rollout/i })).toBeVisible({ timeout: 15000 });
    await expect.poll(record, { timeout: 10000 }).toEqual([{ status: 'IN_PROGRESS', score: null, completed: false, sentEmail: false }]);
    await page.getByRole('radio', { name: 'The customer Champion' }).check();
    await page.getByRole('radio', { name: 'One 30-minute readiness review' }).check();
    const submit = page.getByRole('button', { name: 'Submit knowledge check' });
    let refused = 0;
    await page.route(progressUrl, async (route) => {
      const request = route.request();
      if (request.method() === 'PUT' && request.postDataJSON()?.status === 'COMPLETED') {
        refused++;
        return route.fulfill({ status: 503, json: { message: 'Synthetic rejection' } });
      }
      return route.continue();
    });
    await submit.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: /could not confirm your progress was saved/i })).toBeVisible();
    await expect(page.getByText(/Lesson complete\./)).toHaveCount(0);
    assert.equal(refused, 1);
    assert.deepEqual(record(), [{ status: 'IN_PROGRESS', score: null, completed: false, sentEmail: false }]);
    console.log('PASS a rejected assessment leaves the database in progress and does not claim completion.');
    await page.unroute(progressUrl);
    const receipt = page.waitForResponse(r => r.url() === progressUrl && r.request().method() === 'PUT');
    await submit.press('Enter');
    assert.equal((await receipt).status(), 200);
    await expect(page.getByText('Passed with 100%. Lesson complete.')).toBeVisible();
    const expected = [{ status: 'COMPLETED', score: 100, completed: true, sentEmail: false }];
    assert.deepEqual(record(), expected);
    await writer.context.close();

    const reader = await signIn(browser, stack);
    assert.equal(reader.organizationId, organizationId);
    assert.notEqual(reader.sessionId, writer.sessionId);
    const fresh = reader.page.waitForResponse(r => r.url() === api + '/api/onboarding/progress/me' && r.request().method() === 'GET');
    await reader.page.goto('/academy/start-here');
    const response = await fresh;
    assert.equal(response.status(), 200);
    const saved = (await response.json()).data.items.filter(row => row.moduleKey === 'start-here');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].status, 'COMPLETED');
    assert.equal(saved[0].score, 100);
    assert.ok(saved[0].completedAt);
    await expect(reader.page.getByText('Complete · 100%', { exact: true })).toBeVisible();
    assert.deepEqual(record(), expected);
    console.log('PASS real local API stored one completed assessment; a separate authenticated browser session and PostgreSQL agreed. No email was sent.');

    const team = reader.page;
    const teamRoot = api + '/api/organizations/current/';
    const read = path => team.waitForResponse(r => r.url() === teamRoot + path && r.request().method() === 'GET');
    const responses = Promise.all([read('members'), read('invitations')]);
    await team.goto('/settings');
    const [members, invitations] = await responses;
    assert.equal(members.status(), 200);
    assert.equal(invitations.status(), 200);
    const roster = (await members.json()).data.items;
    assert.equal(roster.length, 1);
    assert.equal(roster[0].user.email, stack.ownerEmail);
    assert.equal(roster[0].organizationId, organizationId);
    assert.deepEqual((await invitations.json()).data.items, []);
    await team.getByRole('button', { name: /^Team\b/i }).press('Enter');
    await expect(team.getByRole('listitem').filter({ hasText: stack.ownerEmail })).toBeVisible();
    await expect(team.getByText('No organization members yet')).toHaveCount(0);
    await expect(team.getByText('No invitations yet')).toBeVisible();
    console.log('PASS the authorized owner sees their actual membership and a genuinely empty invitation list. No invitation created.');
    const invalidInvites = teamRoot + 'invitations';
    await team.route(invalidInvites, route => route.request().method() === 'GET'
      ? route.fulfill({ status: 200, json: { data: {}, error: null } }) : route.abort());
    await team.reload();
    await team.getByRole('button', { name: /^Team\b/i }).press('Enter');
    await expect(team.getByText('Could not verify pending invitations.')).toBeVisible({ timeout: 15000 });
    await expect(team.getByText('No invitations yet')).toHaveCount(0);
    await team.unroute(invalidInvites);
    await team.getByRole('button', { name: 'Retry invitations' }).press('Enter');
    await expect(team.getByText('No invitations yet')).toBeVisible();
    console.log('PASS an unreadable invitation result is unknown, not empty; keyboard retry returns the real empty list.');
    const readinessUrl = api + '/api/onboarding/readiness';
    await team.route(readinessUrl, route => route.fulfill({ status: 503, json: { message: 'Synthetic unavailable' } }));
    await team.goto('/academy');
    await expect(team.getByText('Launch readiness is unavailable.')).toBeVisible({ timeout: 15000 });
    await expect(team.getByText('0%', { exact: true })).toHaveCount(0);
    await expect(team.getByRole('link', { name: 'Request review', exact: true })).toHaveCount(0);
    await team.unroute(readinessUrl);
    const retry = team.waitForResponse(response =>
      response.url() === readinessUrl && response.request().method() === 'GET');
    await team.getByRole('button', { name: 'Retry readiness' }).press('Enter');
    const readinessResponse = await retry;
    assert.equal(readinessResponse.status(), 200);
    const { data: { readiness } } = await readinessResponse.json();
    const steps = [...readiness.trainingSteps, ...readiness.operationalSteps];
    assert.ok(steps.length > 0);
    assert.equal(readiness.totalSteps, steps.length);
    assert.equal(readiness.completedSteps, steps.filter(step => step.complete).length);
    assert.equal(readiness.readyForReview, false);
    await expect(team.getByText(
      `${readiness.completedSteps} of ${readiness.totalSteps} training and workspace steps recorded.`,
      { exact: true },
    )).toBeVisible();
    await expect(team.getByText('Launch readiness is unavailable.')).toHaveCount(0);
    await expect(team.getByRole('link', { name: 'Request review', exact: true })).toHaveCount(0);
    console.log('PASS unavailable readiness is not rendered as zero or ready; retry returns real workspace evidence.');
    await reader.context.close();
  } finally { await browser.close(); }
});
