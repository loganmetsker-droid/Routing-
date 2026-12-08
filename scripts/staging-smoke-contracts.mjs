// Never turn an unreadable response into evidence of an empty tenant list.
export function requireApiList(payload, key) {
  if (payload?.error) throw new Error('API list response contains an error');
  const data = payload && typeof payload === 'object' && 'data' in payload
    ? payload.data : payload;
  const checkedRecords = (items) => {
    if (items.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error('API list response contains unverifiable records');
    }
    return items;
  };
  if (Array.isArray(data)) return checkedRecords(data);
  for (const field of ['items', key]) {
    if (data && typeof data === 'object' && Object.hasOwn(data, field)) {
      if (Array.isArray(data[field])) return checkedRecords(data[field]);
      throw new Error('API list response is malformed');
    }
  }
  throw new Error('API list response is missing');
}

// Both hosted checks must see the current Nest response, not an old fixture
// or a cached page. The endpoint is bounded and reports the wire-page count.
export function requireStaffOrganizationPage(payload, cacheControl) {
  const data = payload?.data;
  if (!String(cacheControl ?? '').split(',').some((value) => value.trim().toLowerCase() === 'no-store') ||
      !data || !Array.isArray(data.items) || Object.hasOwn(data, 'organizations') ||
      data.total !== data.items.length || data.items.length > 50) {
    throw new Error('Staff organization page is not a current, bounded response');
  }
  const items = requireApiList(payload, 'organizations');
  if (data.nextCursor !== null &&
      (items.length !== 50 || data.nextCursor !== items.at(-1).id)) {
    throw new Error('Staff organization page cursor does not match the bounded list');
  }
  return items;
}

export function requireUniqueSyntheticLead(payload, expected) {
  const matches = requireApiList(payload, 'leads').filter((lead) =>
    lead.workEmail === expected.workEmail &&
    lead.source === expected.source &&
    lead.company === expected.company,
  );
  if (matches.length === 0) throw new Error('synthetic lead was not found in the operator queue');
  if (matches.length !== 1) throw new Error('synthetic lead identity is not unique');
  return matches[0];
}

export function validateGenericLeadReceipt(payload) {
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      data.accepted !== true || Object.keys(data).length !== 1) {
    throw new Error('public lead response must contain only the generic accepted receipt');
  }
  return true;
}

export function validateMonitoringAcknowledgement(payload, eventId) {
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  if (!data || typeof data !== 'object' || data.eventId !== eventId || data.acknowledged !== true) {
    throw new Error('monitoring acknowledgement must confirm the exact event id');
  }
  return true;
}

export function sanitizeEvidenceUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

export function requireLeadStatus(payload, expected) {
  const matches = requireApiList(payload, 'leads').filter((lead) => lead.id === expected.id);
  if (matches.length !== 1) throw new Error('lead status readback is missing or not unique');
  if (matches[0].status !== expected.status) throw new Error('lead status did not match the requested update');
  return matches[0];
}

export function validateRoutingProvenance(provenance) {
  const issues = [];
  if (!provenance || typeof provenance !== 'object') {
    return ['provenance is missing'];
  }
  if (provenance.solver !== 'google-or-tools') {
    issues.push('solver must be google-or-tools');
  }
  if (!String(provenance.solver_version || '').trim()) {
    issues.push('solver_version is missing');
  }
  if (!String(provenance.matrix_provider || '').trim()) {
    issues.push('matrix_provider is missing');
  }
  if (provenance.matrix_provider === 'trovan-estimated') {
    issues.push('estimated matrix provider is not permitted');
  }
  if (provenance.matrix_mode !== 'road_network') {
    issues.push('matrix_mode must be road_network');
  }
  if (provenance.fallback_used !== false) {
    issues.push('fallback_used must be false');
  }
  if (
    !Number.isInteger(provenance.solve_duration_ms) ||
    provenance.solve_duration_ms < 0
  ) {
    issues.push('solve_duration_ms must be a non-negative integer');
  }
  if (provenance.coordinate_coverage_percent !== 100) {
    issues.push('coordinate_coverage_percent must be 100');
  }
  if (!Number.isInteger(provenance.location_count) || provenance.location_count < 3) {
    issues.push('location_count must include the depot and smoke stops');
  }
  return issues;
}

export function validateRoutingReadiness(payload) {
  const issues = [];
  if (!payload || typeof payload !== 'object' || payload.status !== 'ready') {
    issues.push('authenticated routing readiness must report ready');
  }
  if (payload?.matrixMode !== 'road_network') {
    issues.push('authenticated routing readiness must prove road_network');
  }
  return issues;
}

export function optimizerOrganizationHeader(organizationId) {
  if (typeof organizationId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(organizationId)) {
    throw new Error('Optimizer requires the verified synthetic staging organization UUID');
  }
  return { 'x-trovan-organization-id': organizationId };
}

export function validateTenantIdentities(primaryUser, secondaryUser) {
  const issues = [];
  const primaryOrganizationId = String(primaryUser?.organizationId || '').trim();
  const secondaryOrganizationId = String(secondaryUser?.organizationId || '').trim();
  const privileged = new Set(['OWNER', 'ADMIN']);
  const hasPrivilegedRole = (user) =>
    Array.isArray(user?.roles) &&
    user.roles.some((role) => privileged.has(String(role).trim().toUpperCase()));

  if (!primaryOrganizationId) issues.push('primary organization id is missing');
  if (!secondaryOrganizationId) issues.push('secondary organization id is missing');
  if (
    primaryOrganizationId &&
    secondaryOrganizationId &&
    primaryOrganizationId === secondaryOrganizationId
  ) {
    issues.push('staging tenant identities must belong to different organizations');
  }
  if (!hasPrivilegedRole(primaryUser)) {
    issues.push('primary staging identity must have OWNER or ADMIN role');
  }
  if (!hasPrivilegedRole(secondaryUser)) {
    issues.push('secondary staging identity must have OWNER or ADMIN role');
  }
  return issues;
}

export function validateDriverIdentity(driverUser, primaryUser) {
  const issues = [];
  const driverOrganizationId = String(driverUser?.organizationId || '').trim();
  const primaryOrganizationId = String(primaryUser?.organizationId || '').trim();
  const roles = Array.isArray(driverUser?.roles)
    ? driverUser.roles.map((role) => String(role).trim().toUpperCase()) : [];
  if (!driverOrganizationId || !primaryOrganizationId || driverOrganizationId !== primaryOrganizationId) {
    issues.push('staging driver must belong to the primary test organization');
  }
  if (!roles.includes('DRIVER') || roles.some((role) => role !== 'DRIVER')) {
    issues.push('staging driver must have only the DRIVER role');
  }
  if (!driverUser?.id || driverUser.id === primaryUser?.id) {
    issues.push('staging driver must be a distinct authenticated user');
  }
  return issues;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fixtureOrgInputs = Object.freeze({
  primary: 'STAGING_FIXTURE_PRIMARY_ORG_ID',
  second: 'STAGING_FIXTURE_SECOND_ORG_ID',
  staff: 'STAGING_FIXTURE_STAFF_ORG_ID',
});

export function stagingFixtureOrganizationConfig(env = process.env) {
  const organizations = {};
  const issues = [];
  for (const [actor, name] of Object.entries(fixtureOrgInputs)) {
    const id = String(env[name] || '').trim().toLowerCase();
    if (!uuid.test(id)) issues.push({ name, reason: 'must pin a staging organization UUID' });
    organizations[actor] = id;
  }
  if (!issues.length && new Set(Object.values(organizations)).size !== 3) {
    issues.push({ name: 'STAGING_FIXTURE_STAFF_ORG_ID', reason: 'all three fixture organizations must be distinct' });
  }
  return { organizations, issues };
}

export function validateStagingFixtureIdentities(users, organizations) {
  const issues = [
    ...validateTenantIdentities(users.primary, users.second),
    ...validateDriverIdentity(users.driver, users.primary),
  ];
  const ids = new Set();
  const sessions = new Set();
  for (const actor of ['primary', 'second', 'driver', 'staff']) {
    const user = users[actor];
    const org = organizations[actor === 'driver' ? 'primary' : actor];
    if (!user || user.organizationId !== org || user.authProvider !== 'workos' ||
        typeof user.id !== 'string' || !user.id.trim() ||
        typeof user.sessionId !== 'string' || !user.sessionId.trim()) {
      issues.push(`${actor} session does not match its pinned WorkOS staging fixture`);
      continue;
    }
    ids.add(user.id);
    sessions.add(user.sessionId);
  }
  if (!issues.length && (ids.size !== 4 || sessions.size !== 4)) {
    issues.push('staging fixture actors must use distinct identities and sessions');
  }
  return issues;
}
