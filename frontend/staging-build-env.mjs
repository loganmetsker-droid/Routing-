const staffInputs = [
  'VITE_AUTH_BYPASS', 'VITE_MOCK_PREVIEW',
  'VITE_STAFF_SUPPORT_UI_ENABLED', 'VITE_STAFF_SUPPORT_WRITES_UI_ENABLED',
];
const customerInputs = [
  'VITE_API_URL', 'VITE_WS_URL', 'VITE_WS_WITH_CREDENTIALS',
  'VITE_ENABLE_SOCKETS', 'VITE_API_TIMEOUT_MS', 'VITE_ESRI_BASEMAP_BROWSER_KEY',
];

function secureOrigin(value, name, label, protocols = ['https:']) {
  let origin;
  try {
    const url = new URL(value);
    if (protocols.includes(url.protocol) && !url.username && !url.password &&
        (value === url.origin || value === `${url.origin}/`)) origin = url.origin;
  } catch { /* Never echo a configured value. */ }
  if (!origin) throw new Error(`${label} requires ${name} to be an explicit ${protocols.length === 1 ? 'HTTPS' : 'HTTPS or WSS'} origin.`);
  return origin;
}

function assertProtectedBuild(env, staff, staging) {
  const label = staging ? 'Protected staging' : 'Protected production';
  const allowed = new Set(['VITE_REST_API_URL', 'VITE_RELEASE_SHA',
    ...(staff ? staffInputs : customerInputs)]);
  if (Object.keys(env).some((key) => key.startsWith('VITE_') && !allowed.has(key))) {
    // Only emit the name of the reviewed legacy variable; arbitrary input is not safe to log.
    throw new Error(env.VITE_GRAPHQL_URL === undefined
      ? `${label} rejects unexpected VITE_ inputs.`
      : `${label} does not accept VITE_GRAPHQL_URL.`);
  }
  if (env.NODE_ENV !== 'production') throw new Error(`${label} requires a production-mode build.`);
  const backend = secureOrigin(env.VITE_REST_API_URL, 'VITE_REST_API_URL', label);
  if (!/^[a-f0-9]{40}$/.test(env.VITE_RELEASE_SHA ?? '')) {
    throw new Error(`${label} requires an exact VITE_RELEASE_SHA.`);
  }
  if (!staff) {
    if (secureOrigin(env.VITE_API_URL, 'VITE_API_URL', label) !== backend) {
      throw new Error(`${label}: VITE_API_URL must match VITE_REST_API_URL.`);
    }
    const socket = secureOrigin(env.VITE_WS_URL, 'VITE_WS_URL', label, staging ? ['https:'] : ['https:', 'wss:']);
    if (staging && socket !== backend) {
      throw new Error(`${label}: VITE_WS_URL must match VITE_REST_API_URL.`);
    }
    if (env.VITE_ENABLE_SOCKETS !== 'true' || env.VITE_WS_WITH_CREDENTIALS !== String(staging)) {
      throw new Error(`${label} requires ${staging ? 'credentialed' : 'non-credentialed'} browser sockets.`);
    }
    // Accept only the reviewed ArcGIS API-key formats, not URLs, bearer headers
    // or generic service credentials. Provider scope and expiry need a hosted check.
    if (!/^AAP(?:T)?K[A-Za-z0-9._~-]{32,}$/.test(env.VITE_ESRI_BASEMAP_BROWSER_KEY ?? '')) {
      throw new Error(`${label} requires an origin-restricted VITE_ESRI_BASEMAP_BROWSER_KEY.`);
    }
  }
}

export function assertProtectedStagingBuild(env, { staff = false } = {}) {
  assertProtectedBuild(env, staff, true);
}

export function assertProtectedProductionBuild(env, { staff = false } = {}) {
  assertProtectedBuild(env, staff, false);
}
