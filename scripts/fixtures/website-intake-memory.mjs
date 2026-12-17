import { DatabaseSync } from 'node:sqlite';

// Test-only table, assembled directly in memory: no migration runner or provider.
export function websiteIntakeMemory() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE marketing_leads (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, work_email TEXT NOT NULL, company TEXT NOT NULL,
    fleet_size TEXT NOT NULL, exact_fleet_size INTEGER, request_type TEXT NOT NULL, notes TEXT,
    source TEXT NOT NULL, page_path TEXT, status TEXT NOT NULL, notification_status TEXT NOT NULL,
    notification_error TEXT, notification_message_id TEXT, ip_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE website_lead_close_audit (
    receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES marketing_leads(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL UNIQUE,
    actor_id TEXT NOT NULL,
    previous_status TEXT NOT NULL CHECK(previous_status IN ('new', 'contacted', 'qualified')),
    closed_at TEXT NOT NULL
  )`);
  const prepare = (sql) => {
    const stmt = db.prepare(sql);
    return { bind: (...values) => ({
      first: async () => stmt.get(...values),
      all: async () => ({ success: true, results: stmt.all(...values) }),
      run: async () => ({ success: true, meta: { changes: Number(stmt.run(...values).changes) } }),
    }) };
  };
  return { db, binding: { prepare, async batch(statements) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }, withSession(mode) {
    if (mode !== 'first-primary') throw new Error('Expected fresh primary readback');
    return { prepare };
  } } };
}
