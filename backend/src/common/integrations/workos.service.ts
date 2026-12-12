import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WorkOS } from '@workos-inc/node';

type WorkosAuthorizationOptions = {
  audience?: 'customer' | 'staff';
  connectionId?: string;
  invitationToken?: string;
  organizationId?: string;
  provider?:
    | 'authkit'
    | 'AppleOAuth'
    | 'GitHubOAuth'
    | 'GoogleOAuth'
    | 'MicrosoftOAuth';
  state?: string;
  codeChallenge?: string;
};

type WorkosAuthenticateWithCodeOptions = {
  audience?: 'customer' | 'staff';
  code: string;
  codeVerifier?: string;
  invitationToken?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

type WorkosInvitationOptions = {
  email: string;
  expiresInDays?: number;
  inviterUserId?: string | null;
  organizationId?: string;
  roleSlug?: string;
};

type WorkosConfiguration = {
  enabled: boolean;
  configured: boolean;
  localLoginAllowed: boolean;
  preferredProvider: 'workos' | 'local-config';
  workos: {
    apiKeyConfigured: boolean;
    authkitDomain?: string | null;
    clientIdConfigured: boolean;
    connectionIdConfigured: boolean;
    mfaManagedByProvider: boolean;
    redirectUri?: string | null;
    ssoReady: boolean;
  };
};

const truthy = new Set(['1', 'true', 'yes', 'on']);

@Injectable()
export class WorkosService {
  private readonly workos: WorkOS | null;
  private readonly staffWorkos: WorkOS | null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('WORKOS_API_KEY');
    const clientId = this.configService.get<string>('WORKOS_CLIENT_ID');
    const staffApiKey = this.configService.get<string>('STAFF_WORKOS_API_KEY');
    const staffClientId = this.configService.get<string>('STAFF_WORKOS_CLIENT_ID');

    this.workos =
      apiKey && clientId
        ? new WorkOS(apiKey, {
            clientId,
          })
        : null;
    this.staffWorkos =
      staffApiKey && staffClientId && staffClientId !== clientId
        ? new WorkOS(staffApiKey, { clientId: staffClientId })
        : null;
  }

  private getAuthProvider() {
    return this.configService.get<string>('AUTH_PROVIDER', 'local-config');
  }

  private getFrontendUrl() {
    return this.configService.get<string>('FRONTEND_URL', 'http://127.0.0.1:5184');
  }

  private getWorkosRedirectUri() {
    return this.configService.get<string>(
      'WORKOS_REDIRECT_URI',
      `${this.getFrontendUrl().replace(/\/+$/, '')}/auth/callback`,
    );
  }

  isStaffAuthConfigured() {
    return Boolean(
      this.staffWorkos &&
      this.configService.get<string>('STAFF_WORKOS_REDIRECT_URI')?.trim() &&
      this.configService.get<string>('STAFF_WORKOS_LOGOUT_REDIRECT_URI')?.trim(),
    );
  }

  private getStaffRedirectUri() {
    const uri = this.configService.get<string>('STAFF_WORKOS_REDIRECT_URI')?.trim();
    if (!uri) throw new Error('STAFF_WORKOS_REDIRECT_URI is required for staff sign-in');
    return uri;
  }

  private getLogoutReturnTo() {
    return this.configService.get<string>(
      'WORKOS_LOGOUT_REDIRECT_URI',
      `${this.getFrontendUrl().replace(/\/+$/, '')}/login`,
    );
  }

  private getLocalLoginAllowed() {
    const configured = this.configService.get<string>('ALLOW_LOCAL_AUTH');
    if (configured !== undefined) {
      return truthy.has(configured.toLowerCase());
    }
    return ['development', 'test'].includes(
      this.configService.get<string>('NODE_ENV', 'development'),
    );
  }

  isConfigured() {
    return Boolean(
      this.workos &&
        this.configService.get<string>('WORKOS_API_KEY') &&
        this.configService.get<string>('WORKOS_CLIENT_ID'),
    );
  }

  isEnabled() {
    return this.getAuthProvider() === 'workos' && this.isConfigured();
  }

  getConfiguration(): WorkosConfiguration {
    return {
      enabled: this.isEnabled(),
      configured: this.isConfigured(),
      localLoginAllowed: this.getLocalLoginAllowed(),
      preferredProvider: this.getAuthProvider() === 'workos' ? 'workos' : 'local-config',
      workos: {
        apiKeyConfigured: Boolean(this.configService.get<string>('WORKOS_API_KEY')),
        authkitDomain:
          this.configService.get<string>('WORKOS_AUTHKIT_DOMAIN') || null,
        clientIdConfigured: Boolean(
          this.configService.get<string>('WORKOS_CLIENT_ID'),
        ),
        connectionIdConfigured: Boolean(
          this.configService.get<string>('WORKOS_CONNECTION_ID'),
        ),
        mfaManagedByProvider: this.isConfigured(),
        redirectUri: this.getWorkosRedirectUri(),
        ssoReady: this.isConfigured(),
      },
    };
  }

  getAuthorizationUrl(options: WorkosAuthorizationOptions = {}) {
    const workos = options.audience === 'staff' ? this.staffWorkos : this.workos;
    if (!workos || (options.audience === 'staff' && !this.isStaffAuthConfigured())) {
      throw new Error('WorkOS is not configured');
    }

    return workos.userManagement.getAuthorizationUrl({
      clientId: this.configService.getOrThrow<string>(options.audience === 'staff' ? 'STAFF_WORKOS_CLIENT_ID' : 'WORKOS_CLIENT_ID'),
      connectionId: options.audience === 'staff'
        ? undefined
        : options.connectionId || this.configService.get<string>('WORKOS_CONNECTION_ID') || undefined,
      organizationId: options.organizationId,
      provider: options.provider || 'authkit',
      redirectUri: options.audience === 'staff' ? this.getStaffRedirectUri() : this.getWorkosRedirectUri(),
      state: options.state,
      codeChallenge: options.codeChallenge,
      codeChallengeMethod: 'S256',
    });
  }

  async authenticateWithCode(options: WorkosAuthenticateWithCodeOptions) {
    const workos = options.audience === 'staff' ? this.staffWorkos : this.workos;
    if (!workos || (options.audience === 'staff' && !this.isStaffAuthConfigured())) {
      throw new Error('WorkOS is not configured');
    }

    return workos.userManagement.authenticateWithCode({
      clientId: this.configService.getOrThrow<string>(options.audience === 'staff' ? 'STAFF_WORKOS_CLIENT_ID' : 'WORKOS_CLIENT_ID'),
      code: options.code,
      codeVerifier: options.codeVerifier,
      invitationToken: options.invitationToken,
      ipAddress: options.ipAddress || undefined,
      userAgent: options.userAgent || undefined,
    });
  }

  async sendInvitation(options: WorkosInvitationOptions) {
    if (!this.workos) {
      throw new Error('WorkOS is not configured');
    }

    return this.workos.userManagement.sendInvitation({
      email: options.email,
      expiresInDays: options.expiresInDays,
      inviterUserId: options.inviterUserId || undefined,
      organizationId: options.organizationId,
      roleSlug: options.roleSlug,
    });
  }

  getLogoutUrl(sessionId: string, audience: 'customer' | 'staff' = 'customer') {
    const workos = audience === 'staff' ? this.staffWorkos : this.workos;
    if (!workos) {
      throw new Error('WorkOS is not configured');
    }

    return workos.userManagement.getLogoutUrl({
      sessionId,
      returnTo: audience === 'staff'
        ? this.configService.getOrThrow<string>('STAFF_WORKOS_LOGOUT_REDIRECT_URI')
        : this.getLogoutReturnTo(),
    });
  }

  async checkAvailability(timeoutMs = 3_000) {
    if (!this.workos) return false;
    const local = ['development', 'test'].includes(this.configService.get<string>('NODE_ENV', 'development'));
    if (!local && !this.configService.get<string>('WORKOS_WEBHOOK_SECRET')) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.workos.userManagement.listUsers({ limit: 1 }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('WorkOS readiness probe timed out')),
            timeoutMs,
          );
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
