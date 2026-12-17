import assert from 'node:assert/strict';
import test from 'node:test';
import {
  requireApiList,
  requireStaffOrganizationPage,
  requireLeadStatus,
  requireUniqueSyntheticLead,
  validateDriverIdentity,
  validateGenericLeadReceipt,
  validateMonitoringAcknowledgement,
  sanitizeEvidenceUrl,
  stagingFixtureOrganizationConfig,
  validateRoutingProvenance,
  validateRoutingReadiness,
  validateTenantIdentities,
  validateStagingFixtureIdentities,
} from './staging-smoke-contracts.mjs';

test('strict fixture identity checks bind live sessions to the three distinct staging orgs', () => {
  const { organizations, issues } = stagingFixtureOrganizationConfig({
    STAGING_FIXTURE_PRIMARY_ORG_ID: '10000000-0000-4000-8000-000000000001',
    STAGING_FIXTURE_SECOND_ORG_ID: '10000000-0000-4000-8000-000000000002',
    STAGING_FIXTURE_STAFF_ORG_ID: '10000000-0000-4000-8000-000000000003',
  });
  assert.deepEqual(issues, []);
  const actor = (name, roles, org = organizations[name]) => ({
    id: name, authProvider: 'workos', sessionId: `session-${name}`, roles, organizationId: org,
  });
  const users = {
    primary: actor('primary', ['OWNER']), second: actor('second', ['ADMIN']),
    driver: actor('driver', ['DRIVER'], organizations.primary), staff: actor('staff', ['ADMIN']),
  };
  assert.deepEqual(validateStagingFixtureIdentities(users, organizations), []);
  for (const [key, patch] of [
    ['second', { organizationId: organizations.staff }],
    ['driver', { roles: ['DRIVER', 'ADMIN'] }],
    ['staff', { authProvider: 'local-config' }],
    ['staff', { sessionId: '' }],
    ['second', { id: users.primary.id }],
    ['driver', { sessionId: users.primary.sessionId }],
  ]) {
    assert.notEqual(validateStagingFixtureIdentities({ ...users, [key]: { ...users[key], ...patch } }, organizations).length, 0);
  }
});

test('reads actual and legacy list envelopes without hiding records', () => {
  const items = [{ id: 'foreign-key' }];
  for (const payload of [items, { data: items }, { items }, { data: { items, total: 1 } }, { apiKeys: items }, { data: { apiKeys: items } }]) {
    assert.deepEqual(requireApiList(payload, 'apiKeys'), items);
  }
  assert.deepEqual(requireApiList({ data: { items: [] } }, 'apiKeys'), []);
});

test('unreadable or failed lists cannot certify tenant isolation', () => {
  for (const payload of [null, undefined, {}, { data: null }, { data: {} }, { data: { items: null } }, { data: { items: 'bad', apiKeys: [] } }, { data: { apiKeys: {} } }, { error: { message: 'Denied' }, data: { items: [] } }]) {
    assert.throws(() => requireApiList(payload, 'apiKeys'), /API list response/);
  }
});

test('Staff list requires the current, uncached endpoint envelope and a matching bounded cursor', () => {
  const items = Array.from({ length: 50 }, (_, index) => ({ id: `synthetic-${index}` }));
  const data = { items, total: 50, nextCursor: 'synthetic-49' };
  assert.deepEqual(requireStaffOrganizationPage({ data }, 'private, No-Store'), items);
  assert.deepEqual(requireStaffOrganizationPage({ data: { items: [], total: 0, nextCursor: null } }, 'no-store'), []);
  for (const payload of [
    { data: { ...data, nextCursor: 'different-page' } },
    { data: { items: [items[0]], total: 1 } },
    { data: { items: [...items, { id: 'synthetic-50' }], total: 51, nextCursor: null } },
    { data: { ...data, organizations: items } },
    { data, error: { message: 'Denied' } },
    { data: { organizations: items, nextCursor: null } },
  ]) assert.throws(() => requireStaffOrganizationPage(payload, 'no-store'));
  for (const cacheControl of [undefined, 'private', 'x-no-store', 'no-cache']) {
    assert.throws(() => requireStaffOrganizationPage({ data }, cacheControl));
  }
});

test('records without identifiers cannot certify absence of a foreign key', () => {
  for (const item of [null, {}, 'foreign-key', { id: null }, { id: ' ' }]) {
    assert.throws(() => requireApiList({ data: { items: [item] } }, 'apiKeys'), /unverifiable records/);
  }
});

test('proves a generic public lead receipt through the protected operator queue', () => {
  const expected = { workEmail: 'staging-smoke-unique@example.com', source: 'staging-smoke', company: 'Trovan Staging Verification' };
  const lead = { id: 'lead-1', ...expected, status: 'new' };
  assert.equal(requireUniqueSyntheticLead({ data: { leads: [lead] } }, expected).id, 'lead-1');
  assert.throws(() => requireUniqueSyntheticLead({ leads: [] }, expected), /not found/);
  assert.throws(() => requireUniqueSyntheticLead({ leads: [lead, { ...lead, id: 'lead-2' }] }, expected), /not unique/);
});

test('accepts only the generic public lead receipt and rejects internal identifiers', () => {
  assert.equal(validateGenericLeadReceipt({ data: { accepted: true } }), true);
  for (const payload of [
    { accepted: true, id: 'lead-1' },
    { data: { accepted: true, leadId: 'lead-1' } },
    { data: { accepted: true, duplicate: true } },
    { data: { accepted: false } },
  ]) assert.throws(() => validateGenericLeadReceipt(payload), /generic accepted receipt/);
});

test('requires monitoring acknowledgement and exact event correlation together', () => {
  assert.equal(validateMonitoringAcknowledgement({ data: { eventId: 'evt-1', acknowledged: true } }, 'evt-1'), true);
  for (const payload of [
    { data: { eventId: 'evt-other', acknowledged: true } },
    { data: { eventId: 'evt-1', acknowledged: false } },
    { data: { acknowledged: true } },
    { data: { eventId: 'evt-1' } },
  ]) assert.throws(() => validateMonitoringAcknowledgement(payload, 'evt-1'), /exact event id/);
});

test('removes credentials, query parameters, and fragments from recorded URLs', () => {
  assert.equal(sanitizeEvidenceUrl('https://user:secret@example.test/path?token=hidden#section'), 'https://example.test/path');
  assert.equal(sanitizeEvidenceUrl('not a URL'), '[invalid-url]');
});

test('requires a unique status readback for the exact synthetic lead', () => {
  const lead = { id: 'lead-1', workEmail: 'smoke@example.test', status: 'closed' };
  assert.equal(requireLeadStatus({ data: { leads: [lead] } }, { id: 'lead-1', status: 'closed' }).id, 'lead-1');
  assert.throws(() => requireLeadStatus({ data: { leads: [] } }, { id: 'lead-1', status: 'closed' }), /missing or not unique/);
  assert.throws(() => requireLeadStatus({ data: { leads: [{ ...lead, status: 'new' }] } }, { id: 'lead-1', status: 'closed' }), /did not match/);
  assert.throws(() => requireLeadStatus({ data: { leads: [lead, lead] } }, { id: 'lead-1', status: 'closed' }), /missing or not unique/);
});

const valid = {
  solver: 'google-or-tools',
  solver_version: 'ortools-v2-road-matrix',
  matrix_provider: 'contracted-osrm',
  matrix_mode: 'road_network',
  fallback_used: false,
  solve_duration_ms: 18,
  coordinate_coverage_percent: 100,
  location_count: 3,
};

test('accepts complete non-fallback road-network provenance', () => {
  assert.deepEqual(validateRoutingProvenance(valid), []);
});

test('requires a live road-network readiness result, not configuration-only liveness', () => {
  assert.deepEqual(validateRoutingReadiness({ status: 'ready', matrixMode: 'road_network' }), []);
  for (const payload of [null, {}, { status: 'healthy', matrixMode: 'road_network' },
    { status: 'ready', matrixMode: 'estimated' }]) {
    assert.ok(validateRoutingReadiness(payload).length > 0);
  }
});

test('rejects estimated fallback and incomplete provenance', () => {
  const issues = validateRoutingProvenance({
    ...valid,
    matrix_provider: 'trovan-estimated',
    matrix_mode: 'estimated',
    fallback_used: true,
    coordinate_coverage_percent: 66,
  });
  assert.ok(issues.includes('estimated matrix provider is not permitted'));
  assert.ok(issues.includes('matrix_mode must be road_network'));
  assert.ok(issues.includes('fallback_used must be false'));
  assert.ok(issues.includes('coordinate_coverage_percent must be 100'));
});

test('rejects missing evidence', () => {
  assert.deepEqual(validateRoutingProvenance(null), ['provenance is missing']);
});

test('accepts two privileged identities in distinct organizations', () => {
  assert.deepEqual(
    validateTenantIdentities(
      { organizationId: 'org-primary', roles: ['ADMIN'] },
      { organizationId: 'org-secondary', roles: ['OWNER'] },
    ),
    [],
  );
});

test('rejects same-tenant or unprivileged tenant smoke identities', () => {
  const issues = validateTenantIdentities(
    { organizationId: 'org-shared', roles: ['DISPATCHER'] },
    { organizationId: 'org-shared', roles: ['VIEWER'] },
  );
  assert.ok(
    issues.includes('staging tenant identities must belong to different organizations'),
  );
  assert.ok(
    issues.includes('primary staging identity must have OWNER or ADMIN role'),
  );
  assert.ok(
    issues.includes('secondary staging identity must have OWNER or ADMIN role'),
  );
});

test('requires a distinct DRIVER-only identity in the primary test organization', () => {
  const primary = { id: 'user-admin', organizationId: 'org-primary', roles: ['ADMIN'] };
  assert.deepEqual(validateDriverIdentity({ id: 'user-driver', organizationId: 'org-primary', roles: ['DRIVER'] }, primary), []);
  for (const driver of [
    { id: 'user-driver', organizationId: 'org-other', roles: ['DRIVER'] },
    { id: 'user-admin', organizationId: 'org-primary', roles: ['DRIVER'] },
    { id: 'user-driver', organizationId: 'org-primary', roles: ['DRIVER', 'VIEWER'] },
    { id: 'user-driver', organizationId: 'org-primary', roles: ['DISPATCHER'] },
    null,
  ]) {
    assert.notDeepEqual(validateDriverIdentity(driver, primary), []);
  }
});
