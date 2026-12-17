const REQUEST_TYPES = new Set([
  'Route audit',
  'Book demo',
  'Implementation planning',
  'Support',
  'Security review',
  'Privacy Rights Request',
  'Careers',
]);

const FLEET_SIZES = new Set([
  '5–15',
  '16–35',
  '36–75',
  '76–150',
  '151–300',
  '300+ / Custom',
]);

const MAX_BODY_BYTES = 16_384;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60_000;
const REQUEST_KEY = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function normalizeStagingLeadInbox(value) {
  if (typeof value !== 'string') return null;
  const inbox = value.trim();
  if (inbox.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(inbox)
    || /^sales(?:\+[^@]+)?@trytrovan\.com$/i.test(inbox)) return null;
  const at = inbox.lastIndexOf('@');
  return inbox.slice(0, at) + inbox.slice(at).toLowerCase();
}

export async function stagingLeadInboxProof(inbox, probe) {
  return sha256(`trovan-i03-v1:${probe}:${inbox}`);
}

function verifiedStagingInbox(env) {
  const inbox = normalizeStagingLeadInbox(env.STAGING_LEAD_VERIFIED_INBOX);
  return inbox && inbox === normalizeStagingLeadInbox(env.LEAD_INTAKE_EMAIL) ? inbox : null;
}

async function matchesInboxProbe(request, inbox) {
  const probe = request.headers.get('X-Trovan-I03-Probe');
  return Boolean(inbox && probe && REQUEST_KEY.test(probe)
    && request.headers.get('X-Trovan-I03-Inbox-Proof') === await stagingLeadInboxProof(inbox, probe));
}

function usesInboxProbe(request) {
  return request.headers.has('X-Trovan-I03-Probe') || request.headers.has('X-Trovan-I03-Inbox-Proof');
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function cleanString(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength + 1);
}

export function validateLeadPayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const lead = {
    name: cleanString(input.name, 120),
    workEmail: cleanString(input.workEmail, 254).toLowerCase(),
    company: cleanString(input.company, 160),
    fleetSize: cleanString(input.fleetSize, 40),
    requestType: cleanString(input.requestType, 80),
    notes: cleanString(input.notes, 2_000),
    source: cleanString(input.source, 80) || 'trytrovan.com',
    pagePath: cleanString(input.pagePath, 240),
    website: cleanString(input.website, 200),
    exactFleetSize: input.exactFleetSize === undefined || input.exactFleetSize === null || input.exactFleetSize === ''
      ? null
      : Number(input.exactFleetSize),
  };

  if (lead.name.length < 2 || lead.name.length > 120) {
    return { ok: false, error: 'Name must be between 2 and 120 characters.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.workEmail) || lead.workEmail.length > 254) {
    return { ok: false, error: 'Enter a valid work email.' };
  }
  if (lead.company.length < 2 || lead.company.length > 160) {
    return { ok: false, error: 'Company must be between 2 and 160 characters.' };
  }
  if (!FLEET_SIZES.has(lead.fleetSize)) {
    return { ok: false, error: 'Select a valid fleet size.' };
  }
  if (!REQUEST_TYPES.has(lead.requestType)) {
    return { ok: false, error: 'Select a valid request type.' };
  }
  if (lead.notes.length > 2_000 || lead.source.length > 80 || lead.pagePath.length > 240) {
    return { ok: false, error: 'One or more fields exceed the allowed length.' };
  }
  if (lead.exactFleetSize !== null && (!Number.isInteger(lead.exactFleetSize) || lead.exactFleetSize < 1 || lead.exactFleetSize > 100_000)) {
    return { ok: false, error: 'Exact fleet size must be a whole number between 1 and 100,000.' };
  }

  return { ok: true, lead };
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function receiptFor(key) {
  if (!key) return crypto.randomUUID();
  // Keep the browser's retry key separate from the receipt shown to staff.
  const h = await sha256(`trovan-website-intake:v1:${key}`);
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function formatLeadEmail(lead, id) {
  return [
    `Name: ${lead.name}`,
    `Email: ${lead.workEmail}`,
    `Company: ${lead.company}`,
    `Fleet: ${lead.exactFleetSize || lead.fleetSize}`,
    `Request: ${lead.requestType}`,
    lead.pagePath ? `Page: ${lead.pagePath}` : '',
    lead.notes ? `Notes: ${lead.notes}` : '',
    `Lead ID: ${id}`,
  ].filter(Boolean).join('\n');
}

async function notifyPostmark(env, lead, id, recipient) {
  if (!env.POSTMARK_SERVER_TOKEN || !env.LEAD_INTAKE_FROM_EMAIL || !recipient) {
    return { status: 'skipped', error: 'Operator email is not configured', messageId: null };
  }

  try {
    const response = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      signal: AbortSignal.timeout(8_000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': env.POSTMARK_SERVER_TOKEN,
      },
      body: JSON.stringify({
        From: env.LEAD_INTAKE_FROM_EMAIL,
        To: recipient,
        ReplyTo: lead.workEmail,
        Subject: `Trovan ${lead.requestType}: ${lead.company}`,
        Tag: 'trovan-lead-intake',
        Metadata: { trovanLeadId: id, source: lead.source },
        TextBody: formatLeadEmail(lead, id),
        MessageStream: 'outbound',
      }),
    });
    const receipt = await response.json().catch(() => null);
    if (typeof receipt?.ErrorCode === 'number' && receipt.ErrorCode !== 0) {
      return { status: 'failed', error: 'Postmark rejected the operator notification', messageId: null };
    }
    if (!response.ok || receipt?.ErrorCode !== 0 || !receipt?.MessageID) {
      return { status: 'pending', error: 'Operator notification outcome needs reconciliation', messageId: null };
    }
    return { status: 'sent', error: null, messageId: receipt.MessageID };
  } catch {
    return { status: 'pending', error: 'Operator notification outcome needs reconciliation', messageId: null };
  }
}

async function updateNotification(db, id, notification, now) {
  const result = await db.prepare(`
    UPDATE marketing_leads
    SET notification_status = ?, notification_error = ?, notification_message_id = ?, updated_at = ?
    WHERE id = ?
  `).bind(
    notification.status,
    notification.error,
    notification.messageId,
    now,
    id,
  ).run();
  if (result?.success !== true || result.meta?.changes !== 1) {
    throw new Error('Could not confirm notification update');
  }
}

export async function handleLeadRequest(request, env) {
  if (!env.LEADS_DB) {
    return json({ error: 'Lead intake storage is unavailable.' }, 503);
  }

  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    return json({ error: 'Content-Type must be application/json.' }, 415);
  }

  const contentLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return json({ error: 'Request body is too large.' }, 413);
  }

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).byteLength > MAX_BODY_BYTES) {
    return json({ error: 'Request body is too large.' }, 413);
  }

  let input;
  try {
    input = JSON.parse(bodyText);
  } catch {
    return json({ error: 'Request body must contain valid JSON.' }, 400);
  }

  const validated = validateLeadPayload(input);
  if (!validated.ok) return json({ error: validated.error }, 400);
  const lead = validated.lead;

  // A filled hidden website field indicates an automated submission. Return a
  // normal-looking response without storing PII or sending mail.
  if (lead.website) {
    return json({ id: 'accepted', duplicate: false, notificationStatus: 'skipped' }, 202);
  }

  const staging = env.TROVAN_LEAD_INTAKE_ENV === 'staging';
  const inbox = staging ? verifiedStagingInbox(env) : null;
  const i03 = lead.source.toLowerCase() === 'staging-smoke' || usesInboxProbe(request);
  if ((staging && !inbox) || (i03 && (!staging || !await matchesInboxProbe(request, inbox)))) {
    return json({ error: 'Staging intake is unavailable.' }, 503);
  }

  const key = request.headers.get('Idempotency-Key');
  if (key !== null && !REQUEST_KEY.test(key)) {
    return json({ error: 'Invalid request key.' }, 400);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const connectingIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const ipHash = await sha256(`${nowIso.slice(0, 10)}:${connectingIp}`);
  const rateCutoff = new Date(now.getTime() - RATE_WINDOW_MS).toISOString();
  const id = await receiptFor(key);
  const payload = [lead.name, lead.workEmail, lead.company, lead.fleetSize,
    lead.exactFleetSize, lead.requestType, lead.notes || null, lead.source, lead.pagePath || null];
  let inserted;
  try {
    // The existing receipt primary key is the single-winner reservation. Only
    // an inserted row can trigger mail, even when identical POSTs overlap.
    inserted = await env.LEADS_DB.prepare(`
    INSERT INTO marketing_leads (
      id, name, work_email, company, fleet_size, exact_fleet_size,
      request_type, notes, source, page_path, status,
      notification_status, ip_hash, created_at, updated_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'pending', ?, ?, ?
    WHERE (SELECT COUNT(*) FROM marketing_leads WHERE ip_hash = ? AND created_at > ?) < ?
    ON CONFLICT(id) DO NOTHING
  `).bind(id, ...payload, ipHash, nowIso, nowIso, ipHash, rateCutoff, RATE_LIMIT).run();
    if (inserted?.success !== true || ![0, 1].includes(inserted.meta?.changes)) {
      throw new Error('Could not confirm intake write');
    }
    if (inserted.meta.changes === 0) {
      const prior = await env.LEADS_DB.prepare(`
        SELECT name, work_email, company, fleet_size, exact_fleet_size, request_type,
          notes, source, page_path, notification_status
        FROM marketing_leads WHERE id = ?
      `).bind(id).first();
      if (!prior) {
        return json({ error: 'Too many requests. Please wait a minute and try again.' }, 429, { 'Retry-After': '60' });
      }
      const stored = [prior.name, prior.work_email, prior.company, prior.fleet_size,
        prior.exact_fleet_size, prior.request_type, prior.notes, prior.source, prior.page_path];
      if (!key || !stored.every((value, i) => value === payload[i])) {
        return json({ error: 'This request key cannot be used for these details.' }, 409);
      }
      return json({ id, duplicate: true, notificationStatus: prior.notification_status }, 200);
    }
  } catch {
    return json({ error: 'The request could not be confirmed. Try again with the same details.' }, 503);
  }

  const notification = await notifyPostmark(env, lead, id, staging ? inbox : env.LEAD_INTAKE_EMAIL);
  let notificationStatus = 'pending';
  try {
    await updateNotification(env.LEADS_DB, id, notification, new Date().toISOString());
    notificationStatus = notification.status;
  } catch {
    // Acceptance is already durable. A retry must reconcile, never send again.
  }

  return json({
    id,
    duplicate: false,
    notificationStatus,
  }, 201);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Never forward an auth code, return URL, or other website query to the app.
    if (env.CUSTOMER_SIGN_IN_ENABLED === 'true'
      && ['https://trytrovan.com', 'https://www.trytrovan.com'].includes(url.origin)
      && ['/login', '/login/', '/login.html'].includes(url.pathname)
      && ['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 302, headers: {
        // An explicit empty fragment also prevents browser fragment inheritance.
        Location: 'https://app.trytrovan.com/login#',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      } });
    }

    if (url.pathname === '/api/marketing-leads/health' && request.method === 'GET') {
      const staging = env.TROVAN_LEAD_INTAKE_ENV === 'staging';
      const inbox = staging ? verifiedStagingInbox(env) : null;
      const i03 = usesInboxProbe(request);
      const ready = Boolean(
        env.LEADS_DB &&
        env.POSTMARK_SERVER_TOKEN &&
        env.LEAD_INTAKE_FROM_EMAIL &&
        env.LEAD_INTAKE_EMAIL &&
        (!staging || inbox) &&
        (!i03 || (staging && await matchesInboxProbe(request, inbox))),
      );
      return json({
        status: ready ? 'ready' : 'degraded',
        ...(ready && i03 ? { stagingInboxProbe: request.headers.get('X-Trovan-I03-Probe') } : {}),
      }, ready ? 200 : 503);
    }

    if (url.pathname === '/api/marketing-leads') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
      }
      return handleLeadRequest(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
