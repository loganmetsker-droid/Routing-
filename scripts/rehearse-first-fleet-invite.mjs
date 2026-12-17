// No-send only. The disposable backend ignores parent credentials. Additionally
// refuse to submit unless its own public auth configuration confirms NO WorkOS.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';
import { signIn } from './rehearse-first-fleet-import.mjs';

assert.equal(process.argv.length, 2, 'No targets, recipients or provider credentials accepted');
await withFirstFleetLocalStack(async stack => {
  const config = (await (await fetch(stack.api + '/api/auth/config', { redirect: 'error' })).json()).data.auth;
  assert.equal(config.preferredProvider, 'local-config');
  assert.equal(config.configured, false);
  assert.equal(config.workos.apiKeyConfigured, false);
  assert.equal(config.workos.clientIdConfigured, false);
  const email = 'first-fleet-no-send@example.invalid';
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
  const openTeam = async page => {
    await page.goto('/settings');
    await page.getByRole('button', { name: /^Team\b/i }).press('Enter');
  };
  try {
    const writer = await signIn(browser, stack), page = writer.page, org = writer.organizationId;
    assert.match(org, /^[a-f0-9-]{36}$/);
    const summary = () => JSON.parse(stack.checkDb(`SELECT json_build_object(
      'pending',(SELECT count(*) FROM organization_invitations WHERE organization_id='${org}' AND email='${email}'
        AND provider='local' AND status='PENDING' AND provider_invitation_id IS NULL AND accept_url IS NULL),
      'members',(SELECT count(*) FROM organization_memberships WHERE organization_id='${org}'),
      'user',(SELECT count(*) FROM app_users WHERE email='${email}'))`));
    await openTeam(page);
    await expect(page.getByText('No invitations yet')).toBeVisible();
    assert.deepEqual(summary(), { pending: 0, members: 1, user: 0 });
    const outcome = page.waitForResponse(r => r.url() === stack.api + '/api/organizations/current/invitations' && r.request().method() === 'POST');
    await page.getByLabel('Email', { exact: true }).fill(email);
    await expect(page.getByText(/WorkOS is not configured.*no invitation email will be sent/i)).toBeVisible();
    await page.getByRole('button', { name: 'Record invitation' }).press('Enter');
    const response = await outcome;
    assert.equal(response.status(), 201);
    const receipt = (await response.json()).data.invitation;
    assert.equal(receipt.provider, 'local'); assert.equal(receipt.status, 'PENDING');
    assert.ok(!receipt.providerInvitationId && !receipt.acceptUrl);
    const expected = { pending: 1, members: 1, user: 0 };
    assert.deepEqual(summary(), expected);
    console.log('HTTP 201 recorded one local pending intent with no provider receipt or acceptance link; PostgreSQL shows one existing member, zero new users.');
    await expect(page.getByRole('alert').filter({ hasText: /local record only.*no email was sent/i })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: email })).toContainText(/no email was sent/i);
    await writer.context.close();
    const reader = await signIn(browser, stack);
    assert.notEqual(reader.sessionId, writer.sessionId); await openTeam(reader.page);
    await expect(reader.page.getByRole('listitem').filter({ hasText: email })).toContainText(/no email was sent/i);
    await expect(reader.page.getByText('1 member', { exact: true })).toBeVisible();
    assert.deepEqual(summary(), expected);
    console.log('PASS authorized owner sees local-only/no-email evidence, not delivery or membership, on submit and after a fresh session. No outgoing invitation or email was sent.');

    // Display contracts only (not WorkOS tests). Keep the real backend without
    // credentials, block every POST in this section, and verify nothing else
    // reaches PostgreSQL. A provider receipt is not an invitation/acceptance token.
    const tab = reader.page;
    const endpoint = stack.api + '/api/organizations/current/invitations';
    await tab.route(stack.api + '/api/auth/config', r => r.fulfill({ json: { data: { auth: { ...config, configured: true } } } }));
    let mode = 'acknowledged';
    const modeled = { ...receipt, provider: 'workos', providerInvitationId: 'synthetic-receipt-only', providerState: 'PENDING' };
    await tab.route(endpoint, r => {
      const sample = mode === 'acknowledged' ? modeled : { ...modeled, providerInvitationId: null, lastError: 'synthetic-private-diagnostic' };
      if (r.request().method() === 'POST') {
        if (mode === 'lost-response') return r.fulfill({ status: 503, json: { message: 'synthetic-private-diagnostic' } });
        return r.fulfill({ status: 201, json: { data: { invitation: sample } } });
      }
      return r.request().method() === 'GET' ? r.fulfill({ json: { data: { items: [sample], total: 1 } } }) : r.abort();
    });
    await openTeam(tab);
    for (const state of ['acknowledged', 'provider-error', 'lost-response']) {
      mode = state;
      await tab.getByLabel('Email', { exact: true }).fill(email);
      await tab.getByRole('button', { name: 'Send invitation', exact: true }).press('Enter');
      await expect(tab.getByRole('alert').filter({ hasText: state === 'acknowledged'
        ? /WorkOS accepted the invitation request.*not confirmed/i : /outcome unconfirmed.*before submitting again/i })).toBeVisible();
      await expect(tab.getByText(/synthetic-private-diagnostic|synthetic-receipt-only/)).toHaveCount(0);
    }
    assert.deepEqual(summary(), expected);
    console.log('PASS modeled provider acknowledgement, unknown provider result, and transport failure have distinct truthful UI. Private diagnostics hidden; modeled requests made no database or provider writes.');
    await reader.context.close();
  } finally { await browser.close(); }
});
