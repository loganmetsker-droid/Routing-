// Disposable test tool only. Never imported by API, sign-in or deploy workflows.
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

const enabledKey = 'TROVAN_FIRST_OWNER_FIXTURE_ENABLED';
const action = 'enrollment.fixture_first_owner';
const fixture = Object.freeze({
  realm: 'trovan-synthetic-only',
  requestId: 'fixture-enrollment-001',
  orderRef: 'fixture-order-001',
  operator: 'fixture-enrollment-operator',
  approvedBy: 'fixture-enrollment-approver',
  organizationId: 'org_trovan_fixture_001',
  userId: 'user_trovan_fixture_001',
  ownerEmail: 'first-owner-enrollment@trovan.example.test',
  fleetSlug: 'trovan-synthetic-enrollment-001',
  role: 'OWNER',
});
const plan = Object.freeze({ ...fixture, operation: 'create-new-fleet-and-first-owner' });
const confirmation = createHash('sha256').update(JSON.stringify(plan)).digest('hex');

export function requireFirstOwnerFixture(env = process.env) {
  if (env[enabledKey] !== '1' || env.FLEET_RETAIN_FIXTURES !== '1' ||
      env.FLEET_RETAIN_POSTGIS !== '1' ||
      env.DOCKER_HOST !== 'unix:///Users/logan/.docker/run/docker.sock') {
    throw new Error('First-owner enrollment is disabled. This tool only accepts an explicitly enabled disposable local fixture.');
  }
}

export function parseFirstOwnerArguments(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--dry-run')) return {};
  if (args.length === 2 && args[0] === '--confirm' && /^[a-f0-9]{64}$/.test(args[1])) {
    if (args[1] !== confirmation) throw new Error('Confirmation does not match the exact approved synthetic enrollment plan.');
    return { approve: args[1] };
  }
  throw new Error('Use --dry-run or --confirm <fixture-plan-digest>. No account or database inputs are accepted.');
}

// The only customer identity material allowed here is the fixed synthetic
// approval fixture above. No email-based linking, provider calls, or reuse of
// existing identities is implemented. Only the owned stack passes connection
// credentials; nothing can select a database by command-line input.
export async function runFirstOwnerFixture({ port, database, password }, options = {}) {
  requireFirstOwnerFixture();
  const { approve } = options;
  if (Object.keys(options).some((key) => key !== 'approve') ||
      (approve !== undefined && approve !== confirmation)) {
    throw new Error('Confirmation does not match the exact approved synthetic enrollment plan.');
  }
  if (!/^trovan6_audit_fleet_[a-f0-9]{10}$/.test(database) ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^[a-f0-9]{48}$/.test(password)) throw new Error('A new owned fixture database is required.');
  const client = new pg.Client({ host: '127.0.0.1', port, database, user: 'postgres', password,
    connectionTimeoutMillis: 4000, statement_timeout: 8000, lock_timeout: 6000 });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    // These write locks serialize concurrent confirmations, including against
    // the existing application writers on this disposable fixture. Dry-run is
    // a read-only transaction and never takes the write path.
    await client.query(approve ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if ((await client.query('SELECT current_database() AS name')).rows[0]?.name !== database) {
      throw new Error('Fixture database identity changed.');
    }
    if (approve) await client.query('LOCK TABLE organizations, app_users, organization_memberships, organization_service_access, audit_logs IN SHARE ROW EXCLUSIVE MODE');
    const orgs = (await client.query(
      `SELECT o.id, o.slug, o.settings->'identity'->>'workosOrganizationId' AS binding, access.status AS service_status
       FROM organizations o LEFT JOIN organization_service_access access ON access.organization_id = o.id
       WHERE o.slug = $1 OR o.settings->'identity'->>'workosOrganizationId' = $2`,
      [fixture.fleetSlug, fixture.organizationId])).rows;
    const users = (await client.query(
      'SELECT id, email, auth_provider, external_id, is_active FROM app_users WHERE lower(email) = $1 OR (auth_provider = $2 AND external_id = $3)',
      [fixture.ownerEmail, 'workos', fixture.userId])).rows;
    const audits = (await client.query(
      'SELECT id, actor_id, actor_type, entity_type, source, organization_id, new_value FROM audit_logs WHERE entity_id = $1 AND action = $2',
      [fixture.requestId, action])).rows;
    let result;
    if (audits.length) {
      const audit = audits[0], organization = orgs[0], user = users[0];
      const membership = organization && (await client.query(
        'SELECT id, user_id, role, roles, is_default FROM organization_memberships WHERE organization_id = $1',
        [organization.id])).rows;
      if (audits.length !== 1 || orgs.length !== 1 || users.length !== 1 || membership?.length !== 1 ||
        audit.actor_id !== fixture.operator || audit.organization_id !== organization.id ||
        audit.actor_type !== 'fixture_operator' || audit.entity_type !== 'first_owner_enrollment' ||
        audit.source !== 'synthetic_fixture' ||
        audit.new_value?.confirmation !== confirmation || audit.new_value?.approvedBy !== fixture.approvedBy ||
        audit.new_value?.orderRef !== fixture.orderRef || audit.new_value?.role !== fixture.role ||
        organization.slug !== fixture.fleetSlug || organization.binding !== fixture.organizationId ||
        (organization.service_status !== null && organization.service_status !== 'active') ||
        user.email !== fixture.ownerEmail || user.auth_provider !== 'workos' || user.external_id !== fixture.userId ||
        user.is_active !== true || membership[0].user_id !== user.id || membership[0].role !== fixture.role ||
        JSON.stringify(membership[0].roles) !== '["OWNER"]' || membership[0].is_default !== true ||
        audit.new_value?.membershipId !== membership[0].id || audit.new_value?.ownerUserId !== user.id) {
        throw new Error('A previously audited enrollment no longer matches its original decision; review required.');
      }
      result = { status: 'already-applied', receipt: audit.id, membershipId: membership[0].id };
    } else {
      if (orgs.length || users.length) {
        throw new Error('Existing fleet, external identity, or email conflicts with this fresh enrollment. No records were linked.');
      }
      if (!approve) result = { status: 'dry-run', plan, confirmation, writes: 0 };
      else {
        const organizationId = randomUUID(), userId = randomUUID(), membershipId = randomUUID(), receipt = randomUUID();
        async function insert(sql, values) {
          const saved = await client.query(sql + ' RETURNING id',values);
          if (saved.rowCount !== 1 || saved.rows[0].id !== values[0]) {
            throw new Error('Incomplete fixture write; no success receipt was issued.');
          }
        }
        await insert('INSERT INTO organizations(id, name, slug, service_timezone, settings) VALUES ($1,$2,$3,$4,$5)',
          [organizationId, 'Synthetic Enrollment Fleet', fixture.fleetSlug, 'UTC',
            { identity: { workosOrganizationId: fixture.organizationId } }]);
        await insert('INSERT INTO app_users(id, email, display_name, auth_provider, external_id, is_active) VALUES ($1,$2,$3,$4,$5,true)',
          [userId, fixture.ownerEmail, 'Synthetic First Owner', 'workos', fixture.userId]);
        await insert('INSERT INTO organization_memberships(id, organization_id, user_id, role, roles, is_default) VALUES ($1,$2,$3,$4,$5,true)',
          [membershipId, organizationId, userId, fixture.role, JSON.stringify([fixture.role])]);
        await insert('INSERT INTO audit_logs(id, organization_id, actor_id, actor_type, entity_type, entity_id, action, source, new_value) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [receipt, organizationId, fixture.operator, 'fixture_operator', 'first_owner_enrollment', fixture.requestId,
            action, 'synthetic_fixture', { confirmation, orderRef: fixture.orderRef, approvedBy: fixture.approvedBy,
              ownerUserId: userId, membershipId, role: fixture.role }]);
        result = { status: 'applied', receipt, membershipId };
      }
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (connected) await client.query('ROLLBACK').catch(() => undefined);
    // Do not emit driver diagnostics or fixture credentials from the CLI.
    if (error?.code) throw new Error('The disposable enrollment transaction could not complete; no success receipt was issued.');
    throw error;
  } finally {
    await client.end();
  }
}
