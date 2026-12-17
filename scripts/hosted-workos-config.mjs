export function requireHttpsOrigin(value, label) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/.test(url.hostname) &&
        (value === url.origin || value === url.origin + '/')) {
      return url.origin;
    }
  } catch { /* Report only the variable name, never its value. */ }
  throw new Error(label + ' must be an explicit HTTPS origin without credentials, path, query or fragment');
}

const customerFrontendKey = 'PLAYWRIGHT_BASE_URL';
const backendKey = 'LAUNCH_AUDIT_API_URL';

// Only read dedicated app-session cookie pairs, not generic Playwright
// storage-state files or Cloudflare's global/team session. The edge still
// verifies signatures, policy, audience and cookie binding on each request.
function readBrowserAccessCookies(env, audience, frontendOrigin, backendOrigin, required) {
  const bindings = [
    ['TROVAN_STAGING_' + audience.toUpperCase() + '_ACCESS_SESSION', frontendOrigin],
    ['TROVAN_STAGING_API_ACCESS_SESSION', backendOrigin],
  ];
  if (!required && bindings.every(([key]) => !env[key]?.trim())) return undefined;
  const missing = bindings.filter(([key]) => !env[key]?.trim()).map(([key]) => key);
  if (missing.length) throw new Error('Missing hosted browser Access inputs: ' + missing.join(', '));

  const now = Math.floor(Date.now() / 1_000);
  return bindings.flatMap(([key, expectedOrigin]) => {
    try {
      const { hostname, port } = new URL(expectedOrigin);
      const raw = env[key];
      if (port || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname) ||
          /^[\d.]+$/.test(hostname) || hostname.endsWith('.cloudflareaccess.com') ||
          raw.length > 10_000) throw new Error();
      const entry = JSON.parse(raw);
      if (Object.keys(entry).sort().join(',') !== 'authorization,binding,origin' ||
          entry.origin !== expectedOrigin ||
          typeof entry.authorization !== 'string' || entry.authorization.length > 4_000 ||
          typeof entry.binding !== 'string' || entry.binding.length > 4_000 ||
          !/^[\x21-\x7e]+$/.test(entry.binding) || /[",;\\]/.test(entry.binding)) throw new Error();
      const token = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(entry.authorization);
      if (!token) throw new Error();
      const { iat, exp } = JSON.parse(Buffer.from(token[2], 'base64url').toString('utf8'));
      if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
          iat > now + 60 || exp < now + 60 || exp - iat > 8 * 60 * 60 || exp <= iat) throw new Error();
      return [
        ['CF_Authorization', entry.authorization],
        ['CF_Binding', entry.binding],
      ].map(([name, value]) => ({
        name, value, url: expectedOrigin + '/', expires: exp, httpOnly: true, secure: true, sameSite: /** @type {const} */ ('Lax'),
      }));
    } catch {
      throw new Error('Invalid hosted browser Access session: ' + key);
    }
  });
}

// Local tests can skip an unconfigured provider. Protected release runs must
// throw on incomplete configuration, not convert it into a skipped test.
export function readHostedWorkosConfig(env, audience, options = {}) {
  if (audience !== 'customer' && audience !== 'staff') throw new Error('Unsupported hosted WorkOS test audience');
  const staff = audience === 'staff';
  const required = options.required ?? (env['TROVAN_REQUIRE_HOSTED_' + audience.toUpperCase() + '_WORKOS'] === 'true');
  const frontendKey = staff ? 'STAFF_FRONTEND_URL' : customerFrontendKey;
  const prefix = staff ? 'STAFF_WORKOS_TEST_' : 'WORKOS_TEST_';
  const authKey = prefix + 'AUTH_ORIGIN';
  const backend = env[backendKey] || env.STAGING_BACKEND_URL;
  const customerToken = env.LAUNCH_AUDIT_AUTH_TOKEN;
  const driverToken = env.STAGING_DRIVER_AUTH_TOKEN;
  const loginInputs = [
    [frontendKey, env[frontendKey]],
    [backendKey, backend],
    [prefix + 'EMAIL', env[prefix + 'EMAIL']],
    [prefix + 'PASSWORD', env[prefix + 'PASSWORD']],
    staff ? [customerFrontendKey, env[customerFrontendKey]] : ['STAGING_EXPIRED_AUTH_TOKEN', env.STAGING_EXPIRED_AUTH_TOKEN],
    ...(staff || required ? [
      ['LAUNCH_AUDIT_AUTH_TOKEN', customerToken],
      ['STAGING_DRIVER_AUTH_TOKEN', driverToken],
    ] : []),
  ];
  const missing = loginInputs.filter(([, value]) => !value?.trim()).map(([key]) => key);
  if (!required && missing.length) return null;
  if (!env[authKey]?.trim()) missing.push(authKey);
  if (missing.length) throw new Error('Missing hosted WorkOS ' + audience + ' inputs: ' + missing.join(', '));
  if (required && env.PLAYWRIGHT_SKIP_WEBSERVER !== 'true') {
    throw new Error('Required hosted WorkOS checks must set PLAYWRIGHT_SKIP_WEBSERVER=true');
  }

  const frontendOrigin = requireHttpsOrigin(env[frontendKey], frontendKey);
  const backendOrigin = requireHttpsOrigin(backend, env[backendKey] ? backendKey : 'STAGING_BACKEND_URL');
  const authOrigin = requireHttpsOrigin(env[authKey], authKey);
  const origins = [frontendOrigin, backendOrigin, authOrigin];
  if (staff) origins.push(requireHttpsOrigin(env[customerFrontendKey], customerFrontendKey));
  if (new Set(origins).size !== origins.length) {
    throw new Error('Hosted WorkOS ' + audience + ' app, backend and AuthKit must use distinct origins');
  }

  const accessCookies = readBrowserAccessCookies(env, audience, frontendOrigin, backendOrigin, required);
  return { frontendOrigin, backendOrigin, authOrigin, email: env[prefix + 'EMAIL'], password: env[prefix + 'PASSWORD'],
    ...(accessCookies ? { accessCookies } : {}),
    customerToken, driverToken, ...(staff ? {} : { expiredToken: env.STAGING_EXPIRED_AUTH_TOKEN }) };
}

export function requireReleaseWorkosConfig(env) {
  const customer = readHostedWorkosConfig(env, 'customer', { required: true });
  const staff = readHostedWorkosConfig(env, 'staff', { required: true });
  if (customer.authOrigin === staff.frontendOrigin) {
    throw new Error('Customer AuthKit origin must not be the staff app origin');
  }
}
