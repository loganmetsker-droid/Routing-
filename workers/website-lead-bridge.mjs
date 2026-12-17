import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { findWebsiteLeadForStaff, closeWebsiteLeadForStaff } from './website-lead-readback.mjs';

// Standalone private bridge. Do not mount on the public site or a workers.dev
// URL. Hosted configuration is intentionally not supplied by this packet.
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const json = (body, status) => Response.json(body, { status, headers: {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
} });

function serviceAuthorized(request, env) {
  const expected = env.WEBSITE_LEAD_BRIDGE_SECRET;
  const given = request.headers.get('X-Trovan-Bridge-Token');
  if (!/^[a-f0-9]{64}$/.test(expected ?? '') || !/^[a-f0-9]{64}$/.test(given ?? '')) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given, 'hex'));
}

export default {
  async fetch(request, env) {
    if (!serviceAuthorized(request, env)) return json({ error: 'Unavailable.' }, 403);
    // Missing or malformed config must never activate receipt access.
    // Only a separately approved functional rollout may set the exact string 'false'.
    if (env.WEBSITE_LEAD_BRIDGE_INERT !== 'false') return json({ error: 'Unavailable.' }, 503);
    const url = new URL(request.url);
    // I02 is staging-only and default-off. A cross-environment binding is not
    // permitted by the deployment handoff or by this runtime envelope.
    if (env.WEBSITE_LEAD_BRIDGE_ENV !== 'staging' || request.headers.get('X-Trovan-Bridge-Env') !== 'staging' || !env.LEADS_DB) {
      return json({ error: 'Unavailable.' }, 503);
    }
    const match = /^\/internal\/website-leads\/([^/]+)$/.exec(url.pathname);
    if (!match || url.search || !idPattern.test(match[1])) return json({ error: 'Not found.' }, 404);
    const id = match[1].toLowerCase();
    try {
      if (request.method === 'GET') {
        const receipt = await findWebsiteLeadForStaff(env.LEADS_DB, id);
        return receipt ? json({ receipt }, 200) : json({ code: 'WEBSITE_RECEIPT_NOT_FOUND_V1', receiptId: id }, 404);
      }
      if (request.method !== 'PATCH') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (raw.length > 512) return json({ error: 'Invalid close request.' }, 400);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid close request.' }, 400); }
      if (!body || typeof body !== 'object' || Object.keys(body).length !== 2) {
        return json({ error: 'Invalid close request.' }, 400);
      }
      const result = await closeWebsiteLeadForStaff(env.LEADS_DB, id, body.updatedAt, body.actorId);
      if (result.kind === 'missing') return json({ code: 'WEBSITE_RECEIPT_NOT_FOUND_V1', receiptId: id }, 404);
      if (result.kind === 'stale') return json({ error: 'Receipt changed. Refresh before closing.' }, 409);
      return json({ receipt: result.receipt }, 200);
    } catch (error) {
      // Invalid JSON/close input is rejected without touching the store.
      if (error instanceof TypeError && error.message === 'Invalid close request.') {
        return json({ error: 'Invalid close request.' }, 400);
      }
      return json({ error: 'Website receipts are unavailable.' }, 503);
    }
  },
};
