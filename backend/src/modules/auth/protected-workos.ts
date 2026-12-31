import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

type Identity = { userId: string; organizationId: string; email: string; expiresAtMs: number };
type Staff = Identity & { sessionId: string; factorId?: string };
type RecordData = Record<string, unknown>;

function requireEvidence(value: unknown): asserts value {
  if (!value) throw new ForbiddenException('WorkOS verification unavailable');
}

function record(value: unknown): RecordData {
  requireEvidence(value && typeof value === 'object' && !Array.isArray(value));
  return value as RecordData;
}

function id(value: unknown, prefix: string): string {
  requireEvidence(typeof value === 'string' && value.startsWith(prefix) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value.slice(prefix.length)));
  return value;
}

function list(response: RecordData, unique = false) {
  requireEvidence(response.object === 'list' && Array.isArray(response.data));
  if (unique) {
    const metadata = record(response.list_metadata);
    // These are always first-page queries (no cursor sent). WorkOS can supply
    // a backward cursor on the last page. Never accept a forward cursor.
    requireEvidence(metadata.after === null && response.data.length === 1 &&
      (metadata.before === null || (typeof metadata.before === 'string' &&
        metadata.before.length > 0 && metadata.before === record(response.data[0]).id)));
  }
  return response.data.map(record);
}

function future(value: unknown) {
  requireEvidence(typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value));
  const expiry = new Date(value);
  requireEvidence(expiry.getTime() > Date.now() && expiry.toISOString().slice(0, 19) === value.slice(0, 19));
  return expiry;
}

/**
 * Only the staging rehearsal uses these checks. Identity and session IDs must
 * come from the trusted server-side binding, never from the browser. No cache:
 * every use rechecks both the provider user and their active membership.
 */
export class ProtectedWorkos {
  constructor(private readonly config: ConfigService) {}

  private client(identity: Identity, audience: 'staff' | 'owner') {
    const get = (key: string) => this.config.get<string>(key);
    requireEvidence(get('NODE_ENV') === 'staging' && get('AUTH_PROVIDER') === 'workos' &&
      get('TROVAN_PROTECTED_WORKOS_ENABLED') === '1');
    const customer = id(get('WORKOS_CLIENT_ID'), 'client_');
    const staff = id(get('STAFF_WORKOS_CLIENT_ID'), 'client_');
    const customerKey = id(get('WORKOS_API_KEY'), 'sk_test_');
    const staffKey = id(get('STAFF_WORKOS_API_KEY'), 'sk_test_');
    requireEvidence(customer !== staff && customerKey !== staffKey);
    id(identity.userId, 'user_');
    id(identity.organizationId, 'org_');
    requireEvidence(typeof identity.email === 'string' && /^[^@\s]+@[^@\s]+$/.test(identity.email));
    const now = Date.now();
    requireEvidence(Number.isSafeInteger(identity.expiresAtMs) && identity.expiresAtMs > now);
    const deadline = Math.min(identity.expiresAtMs, now + 8000);
    const sharedSignal = AbortSignal.timeout(deadline - now);
    const apiKey = audience === 'staff' ? staffKey : customerKey;

    // Pin requests to WorkOS, disallow redirects (including POST of a one-time
    // code), and bound the entire verification, not each individual lookup.
    return async (path: string, body?: Record<string, string>, providerDeadline = deadline): Promise<RecordData> => {
      try {
        // A slow lookup or challenge must never authorize a later POST.
        const end = Math.min(deadline, providerDeadline);
        const remaining = end - Date.now();
        requireEvidence(remaining > 0);
        const signal = end < deadline
          ? AbortSignal.any([sharedSignal, AbortSignal.timeout(remaining)]) : sharedSignal;
        signal.throwIfAborted();
        const response = await fetch('https://api.workos.com' + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + apiKey,
            'Cache-Control': 'no-store',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'error',
          signal,
        });
        requireEvidence(response.ok);
        const result = record(await response.json());
        signal.throwIfAborted();
        requireEvidence(Date.now() < end);
        return result;
      } catch {
        // Do not propagate SDK/transport errors, headers, URLs or provider data.
        throw new ForbiddenException('WorkOS verification unavailable');
      }
    };
  }

  private async verifyMembership(identity: Identity, request: ReturnType<ProtectedWorkos['client']>) {
    const { userId, organizationId, email } = identity;
    const query = new URLSearchParams({ user_id: userId, organization_id: organizationId, limit: '2' });
    const [user, memberships] = await Promise.all([
      request('/user_management/users/' + userId),
      request('/user_management/organization_memberships?' + query),
    ]);
    requireEvidence(user.object === 'user' && user.id === userId && user.email_verified === true &&
      typeof user.email === 'string' && user.email.toLowerCase() === email.toLowerCase());
    const [member] = list(memberships, true);
    requireEvidence(member.object === 'organization_membership' && member.user_id === userId &&
      member.organization_id === organizationId && member.status === 'active');
  }

  async verifyOwner(identity: Identity): Promise<void> {
    await this.verifyMembership(identity, this.client(identity, 'owner'));
  }

  private async currentStaff(identity: Staff, request: ReturnType<ProtectedWorkos['client']>) {
    const sessionId = id(identity.sessionId, 'session_');
    const path = '/user_management/users/' + identity.userId;
    const [sessions, factors] = await Promise.all([
      request(path + '/sessions?limit=100'),
      request(path + '/auth_factors?limit=2'),
      this.verifyMembership(identity, request),
    ]);
    // Fail closed if an unusually busy account's session isn't on the first page.
    const matches = list(sessions).filter(session => session.id === sessionId);
    requireEvidence(matches.length === 1);
    const session = matches[0];
    requireEvidence(session.object === 'session' && session.user_id === identity.userId &&
      session.organization_id === identity.organizationId && session.status === 'active' &&
      session.ended_at === null && session.impersonator == null &&
      (session.client_id === undefined || session.client_id === this.config.get('STAFF_WORKOS_CLIENT_ID')) &&
      typeof session.auth_method === 'string' &&
      ['password', 'magic_code', 'oauth', 'passkey', 'sso'].includes(session.auth_method));

    const [factor] = list(factors, true);
    requireEvidence(factor.object === 'authentication_factor' && factor.type === 'totp' &&
      factor.user_id === identity.userId && (factor.status === undefined || factor.status === 'active'));
    const factorId = id(factor.id, 'auth_factor_');
    requireEvidence(identity.factorId === undefined || identity.factorId === factorId);
    return { expiresAt: future(session.expires_at), factorId };
  }

  // This is a *recheck*, not proof of MFA. Match the returned factor to the
  // previously verified server-side record or its immutable approval digest.
  async checkStaff(identity: Staff) {
    return this.currentStaff(identity, this.client(identity, 'staff'));
  }

  async verifyStaff(identity: Staff & { totp: string }) {
    const request = this.client(identity, 'staff');
    requireEvidence(typeof identity.totp === 'string' && /^\d{6}$/.test(identity.totp));
    const evidence = await this.currentStaff(identity, request);
    // AuthKit does not put MFA completion in its sessions or JWTs. Challenge
    // the user's existing authenticator; never accept client-selected factors.
    const sessionEnd = evidence.expiresAt.getTime();
    const challenge = await request('/auth/factors/' + evidence.factorId + '/challenge', {}, sessionEnd);
    const challengeId = id(challenge.id, 'auth_challenge_');
    requireEvidence(challenge.object === 'authentication_challenge' &&
      challenge.authentication_factor_id === evidence.factorId);
    const deadline = challenge.expires_at == null
      ? sessionEnd : Math.min(sessionEnd, future(challenge.expires_at).getTime());
    const verification = await request('/auth/challenges/' + challengeId + '/verify', { code: identity.totp }, deadline);
    const verified = record(verification.challenge);
    if (verified.expires_at != null) future(verified.expires_at);
    requireEvidence(verification.valid === true && verified.object === 'authentication_challenge' &&
      verified.id === challengeId && verified.authentication_factor_id === evidence.factorId &&
      deadline > Date.now());
    return evidence;
  }
}
