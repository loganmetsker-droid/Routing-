// Offline only. Compare independently reviewed pins to redacted Render readbacks.
// Never receive DATABASE_URL, dial PostgreSQL or mutate a firewall here.
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

function requireMatch(ok, code) {
  if (!ok) throw new Error('NETWORK_' + code);
}

function fields(value, keys) {
  requireMatch(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'FIELDS');
}

function ranges(values) {
  requireMatch(Array.isArray(values) && values.length && values.length <= 64, 'RANGES');
  for (const value of values) {
    requireMatch(typeof value === 'string' && /^[0-9.]+\/(?:2[0-9]|3[0-2])$/.test(value), 'CIDR');
    const [ip, prefix] = value.split('/');
    requireMatch(isIPv4(ip) && !/^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip)
      && Number(ip.split('.')[0]) < 224, 'CIDR');
    const address = ip.split('.').reduce((sum, n) => sum * 256 + Number(n), 0);
    // Deliberately conservative: do not widen to a supernet to make a match.
    requireMatch(address % (2 ** (32 - Number(prefix))) === 0, 'CIDR');
  }
  requireMatch(new Set(values).size === values.length, 'DUPLICATE');
  return [...values].sort().join(',');
}

const identifiers = ['workspace', 'service', 'region', 'host', 'database', 'role'];

export function checkNetwork(plan, observed) {
  fields(plan, ['purpose', ...identifiers, 'outbound', 'excludedWorkspaces', 'excludedHosts']);
  fields(observed, [...identifiers, 'port', 'outbound', 'ipAllowList', 'privateService', 'storageAutoscaling']);
  requireMatch(identifiers.every(key => typeof plan[key] === 'string' && plan[key] === observed[key]), 'PIN');
  requireMatch(['staging', 'recovery'].includes(plan.purpose) &&
    plan.database === 'trovan_' + plan.purpose && /^[a-z_][a-z0-9_]{0,62}$/.test(plan.role), 'IDENTITY');
  requireMatch(/^(tea|usr)-[a-z0-9]{1,64}$/.test(plan.workspace) && /^srv-[a-z0-9]{1,64}$/.test(plan.service), 'SERVICE');
  requireMatch(observed.port === 5432 && /^[a-z][a-z0-9-]*$/.test(plan.region) && /^dpg-[a-z0-9-]+\./.test(plan.host) &&
    plan.host.slice(plan.host.indexOf('.') + 1) === plan.region + '-postgres.render.com', 'ENDPOINT');
  for (const [values, target] of [[plan.excludedWorkspaces, plan.workspace], [plan.excludedHosts, plan.host]]) {
    requireMatch(Array.isArray(values) && values.length && values.every(value =>
      typeof value === 'string' && /^[a-z0-9.-]+$/.test(value) && value !== target), 'ISOLATION');
  }
  requireMatch(observed.privateService === true && observed.storageAutoscaling === false, 'SERVICE_SETTINGS');
  const approved = ranges(plan.outbound);
  requireMatch(ranges(observed.outbound) === approved && ranges(observed.ipAllowList) === approved, 'ALLOWLIST');
  // Build the password-free pin from the reviewed values, never from the secret.
  return {
    TROVAN_STAGING_DB_EXPECTED_TARGET: 'postgresql://' + plan.role + '@' + plan.host + ':5432/' + plan.database,
    TROVAN_STAGING_DB_EXPECTED_ROLE: plan.role,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = process.argv.slice(2);
    requireMatch(files.length === 2, 'INPUTS');
    checkNetwork(...files.map(file => JSON.parse(readFileSync(file, 'utf8'))));
    console.log('Network metadata matches only; live TLS, database identity and budget approval still required.');
  } catch (error) {
    console.error(/^NETWORK_[A-Z_]+$/.test(error.message) ? error.message : 'NETWORK_INPUT_REJECTED');
    process.exitCode = 1;
  }
}
