import { isIP } from 'net';
import { promises as dns } from 'dns';
import * as ipaddr from 'ipaddr.js';

export type WebhookDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export function isStrictWebhookEnvironment(env: NodeJS.ProcessEnv): boolean {
  const nodeEnv = String(env.NODE_ENV || 'development').toLowerCase();
  return !['development', 'test'].includes(nodeEnv);
}

export function isPrivateNetworkAddress(address: string): boolean {
  if (!isIP(address)) return true; // Invalid DNS answers fail closed.
  const parsed = ipaddr.parse(address);
  // Mapped/transition encodings are never valid webhook destinations.
  if (parsed.kind() === 'ipv6' && !parsed.match(ipaddr.parse('2000::'), 3)) return true;
  return parsed.range() !== 'unicast';
}

function getAllowedHostPatterns(env: NodeJS.ProcessEnv) {
  return String(env.WEBHOOK_ALLOWED_HOSTS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function hostnameMatchesPattern(hostname: string, pattern: string) {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1);
    return hostname.endsWith(suffix) && hostname !== pattern.slice(2);
  }
  return hostname === pattern;
}

function isAllowedListedHost(hostname: string, env: NodeJS.ProcessEnv) {
  const patterns = getAllowedHostPatterns(env);
  if (patterns.length === 0) {
    return true;
  }
  return patterns.some((pattern) => hostnameMatchesPattern(hostname, pattern));
}

export type OutboundWebhookUrlCheck =
  | { allowed: true; normalizedUrl: string; addresses?: Array<{ address: string; family: number }> }
  | { allowed: false; reason: string };

export function checkOutboundWebhookUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): OutboundWebhookUrlCheck {
  const value = String(rawUrl || '').trim();
  if (!value) return { allowed: false, reason: 'Webhook URL is required' };

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { allowed: false, reason: 'Webhook URL must be a valid URL' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { allowed: false, reason: 'Webhook URL must use http or https' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { allowed: false, reason: 'Webhook URL must include a hostname' };
  }

  if (!isStrictWebhookEnvironment(env)) {
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  if (protocol !== 'https:') return { allowed: false, reason: 'Webhook URL must use HTTPS in this environment' };

  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      reason: 'Webhook URL must not include embedded credentials',
    };
  }

  if (!isAllowedListedHost(hostname, env)) {
    return {
      allowed: false,
      reason: 'Webhook URL host is not in the allowed host list',
    };
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return {
      allowed: false,
      reason: 'Webhook URL cannot target localhost in this environment',
    };
  }

  if (isIP(hostname) && isPrivateNetworkAddress(hostname)) {
    return {
      allowed: false,
      reason: 'Webhook URL cannot target private IP ranges in this environment',
    };
  }

  return { allowed: true, normalizedUrl: parsed.toString() };
}

export async function checkOutboundWebhookResolvedUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  lookup: WebhookDnsLookup = dns.lookup,
): Promise<OutboundWebhookUrlCheck> {
  const urlCheck = checkOutboundWebhookUrl(rawUrl, env);
  if (urlCheck.allowed === false || !isStrictWebhookEnvironment(env)) {
    return urlCheck;
  }

  const hostname = new URL(urlCheck.normalizedUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname)) {
    return { ...urlCheck, addresses: [{ address: hostname, family: isIP(hostname) }] };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    let timer: ReturnType<typeof setTimeout>;
    try {
      addresses = await Promise.race([
        lookup(hostname, { all: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS timeout')), 2000); }),
      ]);
    } finally { clearTimeout(timer); }
  } catch {
    return {
      allowed: false,
      reason: 'Webhook URL hostname could not be resolved',
    };
  }

  if (addresses.length === 0) {
    return {
      allowed: false,
      reason: 'Webhook URL hostname could not be resolved',
    };
  }

  const privateAddress = addresses.find((item) =>
    isPrivateNetworkAddress(item.address) || isIP(item.address) !== item.family,
  );
  if (privateAddress) {
    return {
      allowed: false,
      reason: 'Webhook URL resolves to a private IP range in this environment',
    };
  }

  return { ...urlCheck, addresses };
}
