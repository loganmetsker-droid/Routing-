// Private data adapter, not a Worker entrypoint. The caller must verify the
// Trovan staff session before invoking it and supply the same environment's
// website-intake D1 binding. Do not wire this into the public site Worker.

const LIMIT = 25;
const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const providerMessageId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const notifications = new Set(['pending', 'sent', 'failed', 'skipped']);
const statuses = new Set(['new', 'contacted', 'qualified', 'closed']);
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const query = `
  SELECT id, company, request_type AS requestType,
    notification_status AS notificationStatus, created_at AS createdAt
  FROM marketing_leads
  ORDER BY created_at DESC, id DESC
  LIMIT ?
`;

class WebsiteLeadReadbackUnavailable extends Error {
  constructor() {
    super('Website lead receipts are unavailable.');
    this.name = 'WebsiteLeadReadbackUnavailable';
  }
}

function project(row) {
  const { id, company, requestType, notificationStatus, createdAt } = row;
  if (typeof id !== 'string' || !receiptId.test(id)
    || typeof company !== 'string' || company.length < 2 || company.length > 160
    || typeof requestType !== 'string' || requestType.length < 1 || requestType.length > 80
    || !notifications.has(notificationStatus)
    || typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt) {
    throw new WebsiteLeadReadbackUnavailable();
  }
  return { id, company, requestType, notificationStatus, createdAt };
}

export async function listWebsiteLeadReceipts(db) {
  try {
    // A new Staff session must see the current receipt, not a stale replica.
    const result = await db.withSession('first-primary').prepare(query).bind(LIMIT).all();
    if (result?.success !== true || !Array.isArray(result.results) || result.results.length > LIMIT) {
      throw new WebsiteLeadReadbackUnavailable();
    }
    return result.results.map(project);
  } catch {
    // A failed D1 operation never becomes an empty list or emits a provider diagnostic.
    throw new WebsiteLeadReadbackUnavailable();
  }
}

// Private exact lookup; a receipt may not appear on the first page. No public
// or Staff routing is registered by this adapter.
export async function findWebsiteLeadReceipt(db, id) {
  if (typeof id !== 'string' || !receiptId.test(id)) return null;
  try {
    const result = await db.withSession('first-primary').prepare(`
      SELECT id, company, request_type AS requestType,
        notification_status AS notificationStatus, created_at AS createdAt
      FROM marketing_leads WHERE id = ?
    `).bind(id).all();
    if (result?.success !== true || !Array.isArray(result.results) || result.results.length > 1) {
      throw new WebsiteLeadReadbackUnavailable();
    }
    return result.results.length ? project(result.results[0]) : null;
  } catch {
    throw new WebsiteLeadReadbackUnavailable();
  }
}

export async function findWebsiteLeadForStaff(db, id) {
  if (!receiptId.test(id)) throw new TypeError('Invalid receipt ID.');
  const result = await db.withSession('first-primary').prepare(`
    SELECT id, company, request_type AS requestType, notification_status AS notificationStatus,
      created_at AS createdAt, updated_at AS updatedAt, status, notification_message_id AS notificationMessageId,
      (SELECT COUNT(*) FROM website_lead_close_audit WHERE receipt_id = marketing_leads.id) AS closeAuditCount
    FROM marketing_leads WHERE id = ?
  `).bind(id).all();
  if (result?.success !== true || !Array.isArray(result.results) || result.results.length > 1) {
    throw new WebsiteLeadReadbackUnavailable();
  }
  const row = result.results[0];
  if (!row) return null;
  if (!statuses.has(row.status) || !validTime(row.updatedAt)
    || (row.status === 'closed' && row.closeAuditCount !== 1)
    || (row.status !== 'closed' && row.closeAuditCount !== 0)
    || (row.notificationMessageId !== null && (typeof row.notificationMessageId !== 'string' || !providerMessageId.test(row.notificationMessageId)))) {
    throw new WebsiteLeadReadbackUnavailable();
  }
  return { ...project(row), status: row.status, updatedAt: row.updatedAt,
    notificationMessageId: row.notificationMessageId, source: 'website' };
}

export async function closeWebsiteLeadForStaff(db, id, version, actorId, now = new Date().toISOString()) {
  if (!receiptId.test(id) || !receiptId.test(actorId) || !validTime(version) || !validTime(now)) {
    throw new TypeError('Invalid close request.');
  }
  const event = crypto.randomUUID();
  // Both statements run in one transaction. The UPDATE requires this exact
  // event, not an earlier audit of a different request. A missing audit table
  // or failed audit insert prevents the status mutation.
  const result = await db.batch([
    db.prepare(`
      INSERT INTO website_lead_close_audit (receipt_id, event_id, actor_id, previous_status, closed_at)
      SELECT id, ?, ?, status, ? FROM marketing_leads
      WHERE id = ? AND updated_at = ? AND status IN ('new', 'contacted', 'qualified')
      ON CONFLICT(receipt_id) DO NOTHING
    `).bind(event, actorId, now, id, version),
    db.prepare(`
      UPDATE marketing_leads SET status = 'closed', updated_at = ?
      WHERE id = ? AND updated_at = ? AND status IN ('new', 'contacted', 'qualified')
        AND EXISTS (SELECT 1 FROM website_lead_close_audit WHERE receipt_id = ? AND event_id = ?)
    `).bind(now, id, version, id, event),
  ]);
  if (!Array.isArray(result) || result.length !== 2
    || !result.every(row => row?.success === true && [0, 1].includes(row.meta?.changes))
    || result[0].meta.changes !== result[1].meta.changes) {
    throw new WebsiteLeadReadbackUnavailable();
  }
  const receipt = await findWebsiteLeadForStaff(db, id);
  if (!receipt) return { kind: 'missing' };
  if (receipt.status === 'closed') return { kind: 'closed', receipt };
  return { kind: 'stale' };
}
