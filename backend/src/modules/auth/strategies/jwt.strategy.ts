import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { AuthSession } from '../entities/auth-session.entity';
import { readCurrentAuthority } from '../current-authority';
import { assertWorkosSessionAllowed } from '../workos-revocation.util';

export interface JwtPayload {
  sub: string; // User ID
  email: string;
  role?: string;
  roles?: string[];
  sid?: string;
  organizationId?: string;
  organizationSlug?: string;
  membershipId?: string;
  authProvider?: string;
  authAudience?: 'customer' | 'staff';
  iat?: number;
  exp?: number;
}

export const MAX_JWT_BEARER_TOKEN_LENGTH = 4096;

function firstHeaderValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const entry = value.find((item) => typeof item === 'string');
    return typeof entry === 'string' ? entry : null;
  }
  return null;
}

export function extractJwtFromAuthHeader(req: {
  headers?: Record<string, unknown>;
}): string | null {
  const headers = req?.headers;
  if (!headers) return null;

  const authorization =
    firstHeaderValue(headers.authorization) ??
    firstHeaderValue(headers.Authorization);

  if (!authorization) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match) return null;

  const token = match[1].trim();
  if (!token || token.length > MAX_JWT_BEARER_TOKEN_LENGTH) return null;
  return token;
}

/**
 * JWT Strategy for Passport
 * Validates JWT tokens and extracts user information
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    @InjectRepository(AuthSession)
    private readonly authSessions: Repository<AuthSession>,
  ) {
    super({
      jwtFromRequest: extractJwtFromAuthHeader,
      passReqToCallback: true,
      ignoreExpiration: false,
      secretOrKey: (() => {
        const secret = configService.get<string>('JWT_SECRET');
        if (!secret) {
          throw new Error('JWT_SECRET is required');
        }
        return secret;
      })(),
    });
  }

  async validate(request: { method?: string; route?: { path?: string } }, payload: JwtPayload) {
    // Use the matched server route, never a caller-controlled header or query parameter.
    const passive = request.method === 'GET' && request.route?.path === '/api/auth/session-status';
    // This is called after the token is verified
    // You can add additional validation here (e.g., check if user exists in DB)

    if (!payload.sub || !payload.email || !payload.organizationId) {
      throw new UnauthorizedException('Invalid token payload');
    }

    let currentSession: AuthSession;
    {
      if (!payload.sid) {
        throw new UnauthorizedException('Session is required');
      }
      const session = await this.authSessions.findOne({
        where: { id: payload.sid, userId: payload.sub },
      });
      if (!session || session.revokedAt ||
          session.organizationId !== payload.organizationId) {
        throw new UnauthorizedException('Session has expired');
      }
      if (payload.authProvider && payload.authProvider !== session.authProvider) {
        throw new UnauthorizedException('Session provider mismatch');
      }
      if (payload.authAudience === 'staff' && session.authProvider !== 'workos') {
        throw new UnauthorizedException('Staff session requires WorkOS');
      }
      currentSession = session;
      if (!passive) {
        const touched = await this.authSessions.update(
          { id: session.id, userId: payload.sub, revokedAt: IsNull() },
          { lastSeenAt: new Date() },
        );
        if (touched.affected !== 1) throw new UnauthorizedException('Session has expired');
      }
    }

    const authority = await readCurrentAuthority(this.authSessions.manager, payload.sub, payload.organizationId);
    await assertWorkosSessionAllowed(this.authSessions.manager, currentSession, authority.user);
    if (passive && (payload.authAudience === 'staff' || !await this.authSessions.findOne({
      select: { id: true },
      where: { id: currentSession.id, userId: payload.sub, organizationId: payload.organizationId, revokedAt: IsNull() },
    }))) throw new UnauthorizedException('Session has expired');
    // Return current local authority, never role claims from an older token.
    return {
      userId: payload.sub,
      sessionId: payload.sid,
      email: authority.user.email,
      role: authority.roles[0],
      roles: authority.roles,
      organizationId: payload.organizationId,
      organizationSlug: payload.organizationSlug,
      membershipId: authority.membership.id,
      authProvider: currentSession.authProvider,
      authAudience: payload.authAudience,
    };
  }
}
