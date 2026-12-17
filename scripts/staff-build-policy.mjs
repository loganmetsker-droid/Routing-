const enabled = (value) => ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase());

/**
 * The staging artifact may expose the bounded support read UI for hosted
 * exercise. Customer-data corrections and all unfinished support UI stay
 * closed in the production artifact until their separate acceptance gates.
 */
export function assertStaffBuildPolicy({ mode, env }) {
  if (enabled(env.VITE_AUTH_BYPASS) || enabled(env.VITE_MOCK_PREVIEW)) {
    throw new Error('Staff builds must never enable preview authentication or data.');
  }

  const production = mode === 'production' || mode === 'staff-release-production';
  const deployable = production || mode === 'staff-staging';
  if (deployable && !String(env.VITE_REST_API_URL ?? '').trim()) {
    throw new Error('VITE_REST_API_URL is required for a deployed staff build.');
  }
  if (production && enabled(env.VITE_STAFF_SUPPORT_UI_ENABLED)) {
    throw new Error('Staff support UI requires hosted identity and audit acceptance before production enablement.');
  }
  if (deployable && enabled(env.VITE_STAFF_SUPPORT_WRITES_UI_ENABLED)) {
    throw new Error('Staff support writes require independent security and hosted audit acceptance before deployment.');
  }
}
