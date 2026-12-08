import { randomUUID } from 'node:crypto';
import { normalizeStagingLeadInbox, stagingLeadInboxProof } from '../workers/site.mjs';

const leadPath = '/api/marketing-leads';
const leadUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const messageUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function protectedOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search ||
      url.hash || url.pathname !== '/') throw new Error('Expected a protected HTTPS origin');
  return url.origin;
}

function receipt(result, duplicate) {
  const payload = result?.json;
  const mediaType = result?.response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json' || !payload || typeof payload.id !== 'string' ||
      !leadUuid.test(payload.id) || payload.duplicate !== duplicate || Object.keys(payload).length !== 3 ||
      !['sent', 'failed', 'skipped', 'pending'].includes(payload.notificationStatus)) {
    throw new Error('Expected the website Worker receipt contract (id, duplicate, notificationStatus only)');
  }
  return payload;
}

export function matchesStagingLeadDelivery(details, messageId, { receiptId, expectedInbox }) {
  const inbox = normalizeStagingLeadInbox(expectedInbox);
  return Boolean(inbox && details?.MessageID === messageId && details.Sandboxed === false
    && details.Metadata?.trovanLeadId === receiptId
    && Array.isArray(details.Recipients) && details.Recipients.length === 1
    && normalizeStagingLeadInbox(details.Recipients[0]) === inbox
    && Array.isArray(details.MessageEvents)
    && details.MessageEvents.some(event => event?.Type === 'Delivered'
      && normalizeStagingLeadInbox(event.Recipient) === inbox));
}

export async function probeWebsiteLeadIntake({
  frontendUrl, backendUrl, target, allowWebsiteWrite, partialMode,
  operatorAuthToken, tenantAuthToken, secondOrgAuthToken,
  verifiedInbox, expectStatus, record, probePostmarkDelivery,
}) {
  if (target !== 'staging' || allowWebsiteWrite !== true || !operatorAuthToken) {
    record('lead-intake:website-exercise-preflight', partialMode ? 'skip' : 'fail', {
      reason: 'Require protected staging, a Trovan operator session, and STAGING_WEBSITE_LEAD_EXERCISE=true after reviewing the isolated Worker and test inbox',
    });
    return;
  }
  const expectedInbox = normalizeStagingLeadInbox(verifiedInbox);
  if (!expectedInbox) {
    record('lead-intake:website-exercise-preflight', 'fail', { reason: 'Set STAGING_LEAD_VERIFIED_INBOX after a named verifier confirms the dedicated test inbox' });
    return;
  }
  let website, backend;
  try {
    website = protectedOrigin(frontendUrl);
    backend = protectedOrigin(backendUrl);
    if (website === backend) throw new Error('Origins must differ');
  } catch {
    record('lead-intake:website-exercise-preflight', 'fail', { reason: 'Website and backend must use distinct protected HTTPS origins' });
    return;
  }
  const websiteEndpoint = website + leadPath;
  const operatorEndpoint = backend + leadPath;
  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const probeId = randomUUID();
  const readinessProbe = `${operatorEndpoint}/website/${probeId}`;
  const operatorInit = { headers: auth(operatorAuthToken) };
  for (const [label, token] of [['primary', tenantAuthToken], ['second-org', secondOrgAuthToken]]) {
    if (!token) {
      record(`lead-intake:${label}-tenant-denied`, partialMode ? 'skip' : 'fail', { reason: 'A customer identity is required to prove lead list denial' });
      return;
    }
    if (!await expectStatus(`lead-intake:${label}-tenant-denied`, readinessProbe, 403, { headers: auth(token) })) return;
  }
  // An authorized miss distinguishes a connected, initialized receipt store
  // from a disabled/missing bridge before sending a synthetic request.
  const probe = await expectStatus('lead-intake:website-bridge-miss-http', readinessProbe, 404, operatorInit);
  if (!probe) return;
  if ((probe.json?.error?.message ?? probe.json?.message) !== 'Website receipt not found.'
    || probe.response.headers.get('X-Trovan-Website-Receipt-Miss') !== probeId) {
    record('lead-intake:website-bridge-ready', 'fail', { reason: 'Did not receive a receipt-matched website bridge miss' });
    return;
  }
  record('lead-intake:website-bridge-ready', 'pass');
  if (!await expectStatus('lead-intake:website-read-denied', websiteEndpoint, 405)) return;
  const inboxProbe = randomUUID();
  const inboxHeaders = {
    'X-Trovan-I03-Probe': inboxProbe,
    'X-Trovan-I03-Inbox-Proof': await stagingLeadInboxProof(expectedInbox, inboxProbe),
  };
  const health = await expectStatus('lead-intake:website-health-http', `${websiteEndpoint}/health`, 200, { headers: inboxHeaders });
  if (health?.json?.status !== 'ready' || health.json.stagingInboxProbe !== inboxProbe) {
    record('lead-intake:website-inbox-verified', 'fail', { reason: 'Website Worker did not confirm the verified staging inbox' });
    return;
  }
  record('lead-intake:website-inbox-verified', 'pass');

  const leadPayload = {
    name: 'Staging Smoke',
    workEmail: `staging-smoke-${randomUUID()}@example.com`,
    company: 'Trovan Staging Verification',
    fleetSize: '5–15',
    requestType: 'Implementation planning',
    notes: 'Automated staging lead-intake verification. Safe to close.',
    source: 'staging-smoke',
    pagePath: '/pricing',
  };
  const submit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), ...inboxHeaders },
    body: JSON.stringify(leadPayload),
  };
  const created = await expectStatus('lead-intake:create-and-persist', websiteEndpoint, 201, submit);
  if (!created) return;
  let accepted;
  try {
    accepted = receipt(created, false);
  } catch (error) {
    record('lead-intake:public-receipt', 'fail', { reason: error.message });
    return;
  }
  const leadId = accepted.id;
  record('lead-intake:public-receipt', 'pass', { leadId });
  // Retry only after acceptance was reported. In particular, never retry mail failure or a pending response.
  if (accepted.notificationStatus === 'sent') {
    const repeated = await expectStatus('lead-intake:duplicate-public-receipt', websiteEndpoint, 200, submit);
    try {
      const duplicate = receipt(repeated, true);
      if (duplicate.id !== leadId || duplicate.notificationStatus !== accepted.notificationStatus) {
        throw new Error('Duplicate request did not return the same lead and notification outcome');
      }
      record('lead-intake:duplicate-public-receipt-contract', 'pass', { leadId });
    } catch (error) {
      record('lead-intake:duplicate-public-receipt-contract', 'fail', { leadId, reason: error.message });
    }
  }

  const websiteReceiptEndpoint = `${operatorEndpoint}/website/${leadId}`;
  const listed = await expectStatus('lead-intake:operator-queue', websiteReceiptEndpoint, 200, operatorInit);
  let persisted;
  try {
    persisted = listed?.json?.data?.receipt ?? listed?.json?.receipt;
    if (!persisted || persisted.source !== 'website' || persisted.id !== leadId || persisted.status !== 'new'
      || persisted.company !== leadPayload.company || persisted.requestType !== leadPayload.requestType
      || !Number.isFinite(Date.parse(persisted.updatedAt)) || new Date(persisted.updatedAt).toISOString() !== persisted.updatedAt) {
      throw new Error('The operator queue did not return the exact new website receipt ID');
    }
  } catch (error) {
    record('lead-intake:durable-readback', 'fail', {
      leadId,
      reason: error.message,
    });
    return;
  }
  record('lead-intake:durable-readback', 'pass', { leadId });
  if (accepted.notificationStatus !== 'sent' || persisted.notificationStatus !== 'sent') {
    record('lead-intake:postmark-api-accepted', 'fail', { leadId, reason: 'Website and staff readback must agree that Postmark accepted the notification' });
  } else {
    record('lead-intake:postmark-api-accepted', 'pass', { leadId });
    const messageId = persisted.notificationMessageId;
    if (typeof messageId !== 'string' || !messageUuid.test(messageId)) {
      record('lead-intake:postmark-message-id', 'fail', { leadId, reason: 'The operator row lacks a valid Postmark message ID' });
    } else {
      record('lead-intake:postmark-message-id', 'pass', { leadId, messageId });
      await probePostmarkDelivery(messageId, { receiptId: leadId, expectedInbox });
    }
  }

  const closed = await expectStatus('lead-intake:close-smoke-record', websiteReceiptEndpoint, 200, {
    method: 'PATCH', headers: { ...operatorInit.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ updatedAt: persisted.updatedAt }),
  });
  if (!closed) return;
  const readback = await expectStatus('lead-intake:close-smoke-record-readback', websiteReceiptEndpoint, 200, operatorInit);
  try {
    const latest = readback?.json?.data?.receipt ?? readback?.json?.receipt;
    if (!latest || latest.id !== leadId || latest.source !== 'website' || latest.status !== 'closed') {
      throw new Error('The exact closed website receipt was not read back.');
    }
    record('lead-intake:close-smoke-record-readback-proof', 'pass', { leadId });
  } catch (error) {
    record('lead-intake:close-smoke-record-readback-proof', 'fail', { leadId, reason: error.message });
  }
}
