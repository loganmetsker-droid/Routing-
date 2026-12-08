import { pathToFileURL } from 'node:url';
import { makeReleaseFetch } from './protected-staging-fetch.mjs';
import { stagingFixtureOrganizationConfig } from './staging-smoke-contracts.mjs';
import { normalizeStagingLeadInbox } from '../workers/site.mjs';

export const stagingProviderInputs = Object.freeze([
  'WORKOS_TEST_EMAIL', 'WORKOS_TEST_PASSWORD', 'STAGING_EXPIRED_AUTH_TOKEN',
  'WORKOS_CLIENT_ID', 'WORKOS_API_KEY', 'WORKOS_REDIRECT_URI', 'WORKOS_LOGOUT_REDIRECT_URI',
  'METRICS_TOKEN', 'ROUTING_SERVICE_INTERNAL_TOKEN', 'ROUTING_MATRIX_BASE_URL',
  'ROUTING_MATRIX_PROVIDER_LABEL', 'ROUTING_MATRIX_TOKEN', 'TROVAN_SOLVER_VERSION', 'GEOCODING_API_KEY',
  'ERROR_MONITORING_WEBHOOK_URL', 'ERROR_MONITORING_WEBHOOK_TOKEN',
  'ERROR_MONITORING_TEST_READBACK_URL', 'ERROR_MONITORING_TEST_ACK_URL',
  'ACCESS_CODE_ENCRYPTION_KEY', 'ACCESS_CODE_KEY_VERSION',
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_LAUNCH', 'STRIPE_PRICE_SCALE',
  'STAGING_WEBHOOK_RECEIVER_URL', 'STAGING_SECOND_ORG_AUTH_TOKEN', 'STAGING_OPERATOR_AUTH_TOKEN',
  'POSTMARK_SERVER_TOKEN', 'POSTMARK_FROM_EMAIL', 'POSTMARK_BOUNCE_WEBHOOK_URL',
  'POSTMARK_WEBHOOK_USERNAME', 'POSTMARK_WEBHOOK_PASSWORD', 'POSTMARK_BOUNCE_HASH_KEY',
  'LEAD_INTAKE_EMAIL', 'LEAD_INTAKE_FROM_EMAIL', 'STAGING_LEAD_VERIFIED_INBOX',
  'R2_BUCKET', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
]);

function credentialFreeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Do not surface the invalid input. */ }
  return null;
}

/** Checks only inputs. Never reads a store, starts a probe, or writes an artifact. */
export function checkStrictStagingSmokeInputs(env = process.env) {
  const value = name => String(env[name] || '').trim();
  const { issues } = stagingFixtureOrganizationConfig(env);
  const issue = (name, reason) => issues.push({ name, reason });
  const required = (name, entry = value(name)) => {
    if (!entry) issue(name, 'required');
    return entry;
  };
  for (const name of stagingProviderInputs) required(name);
  const verifiedInbox = normalizeStagingLeadInbox(value('STAGING_LEAD_VERIFIED_INBOX'));
  if (value('STAGING_LEAD_VERIFIED_INBOX') && !verifiedInbox) {
    issue('STAGING_LEAD_VERIFIED_INBOX', 'must be one verified non-production test inbox');
  }
  if (verifiedInbox && verifiedInbox !== normalizeStagingLeadInbox(value('LEAD_INTAKE_EMAIL'))) {
    issue('LEAD_INTAKE_EMAIL', 'must match the verified staging inbox');
  }
  required('STAGING_AUTH_TOKEN', value('STAGING_AUTH_TOKEN') || value('LAUNCH_AUDIT_AUTH_TOKEN'));
  required('STAGING_DRIVER_AUTH_TOKEN');

  for (const [name, expected] of Object.entries({
    TROVAN_RELEASE_TARGET: 'staging',
    ROUTING_MATRIX_PROVIDER: 'osrm',
    ROUTING_MATRIX_ALLOW_FALLBACK: 'false',
    GEOCODING_PROVIDER: 'mapbox',
    GEOCODING_PERMANENT_ENABLED: 'true',
    STRIPE_ALLOW_TEST_EXERCISE: 'true',
    STAGING_WEBSITE_LEAD_EXERCISE: 'true',
    STAGING_LEAD_THROTTLE_EXERCISE: 'true',
  })) {
    if (value(name) !== expected) issue(name, `must be ${expected}`);
  }
  if (value('STAGING_SMOKE_ALLOW_PARTIAL') === 'true') {
    issue('STAGING_SMOKE_ALLOW_PARTIAL', 'partial mode cannot verify a release');
  }
  if (value('STAGING_REQUIRE_PROVIDER_CHECKS') === 'false') {
    issue('STAGING_REQUIRE_PROVIDER_CHECKS', 'provider checks cannot be disabled');
  }
  const geocodes = value('GEOCODING_MONTHLY_REQUEST_LIMIT');
  if (!/^[1-9]\d*$/.test(geocodes) || !Number.isSafeInteger(Number(geocodes))) {
    issue('GEOCODING_MONTHLY_REQUEST_LIMIT', 'must be a positive integer');
  }
  if (value('STRIPE_SECRET_KEY') && !value('STRIPE_SECRET_KEY').startsWith('sk_test_')) {
    issue('STRIPE_SECRET_KEY', 'must be a Stripe test-mode key');
  }
  for (const name of ['STRIPE_PRICE_LAUNCH', 'STRIPE_PRICE_SCALE']) {
    if (value(name) && !/^price_[0-9A-Za-z]+$/.test(value(name))) issue(name, 'must be a price ID');
  }
  if (value('STRIPE_PRICE_LAUNCH') && value('STRIPE_PRICE_LAUNCH') === value('STRIPE_PRICE_SCALE')) {
    issue('STRIPE_PRICE_SCALE', 'must be a separate price ID');
  }
  if (value('R2_ENDPOINT') && !credentialFreeOrigin(value('R2_ENDPOINT'))) {
    issue('R2_ENDPOINT', 'must be a credential-free HTTPS origin');
  }

  const origins = [
    ['STAGING_FRONTEND_URL', value('STAGING_FRONTEND_URL')],
    ['STAGING_BACKEND_URL', value('STAGING_BACKEND_URL')],
    ['STAGING_ROUTING_SERVICE_URL', value('STAGING_ROUTING_SERVICE_URL') || value('ROUTING_SERVICE_URL')],
  ].map(([name, entry]) => {
    const origin = credentialFreeOrigin(entry);
    if (!origin) issue(name, 'must be a credential-free HTTPS origin');
    return origin;
  });
  if (origins.every(Boolean) && value('TROVAN_RELEASE_TARGET') === 'staging') {
    if (new Set(origins).size !== origins.length) {
      issue('STAGING_FRONTEND_URL', 'frontend, backend and optimizer must use distinct origins');
    }
    try {
      makeReleaseFetch(origins, env);
    } catch {
      issue('TROVAN_STAGING_ACCESS_ORIGINS', 'origins and scoped Access credentials must match protected staging');
    }
  }
  return { ok: issues.length === 0, issues };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = checkStrictStagingSmokeInputs();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
