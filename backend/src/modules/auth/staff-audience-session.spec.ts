import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { AuthSession } from './entities/auth-session.entity';
import { WorkosRevocation } from './entities/workos-revocation.entity';
import { AppUser } from '../organizations/entities/app-user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationMembership } from '../organizations/entities/organization-membership.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

describe('signed application session audience', () => {
  it('signs staff audience only on the issued WorkOS operator token', async () => {
    const user = { id: 'operator', email: 'staff@example.test', role: 'OWNER', roles: ['OWNER'], organizationId: 'operator-org' };
    const manager = {
      getRepository: (entity: unknown) => {
        if (entity === Organization) return { findOne: vi.fn().mockResolvedValue({ id: 'operator-org' }) };
        if (entity === OrganizationServiceAccess || entity === WorkosRevocation) return { findOne: vi.fn().mockResolvedValue(null) };
        if (entity === AppUser) return { findOne: vi.fn().mockResolvedValue({ ...user, isActive: true, authProvider: 'workos', externalId: 'workos-operator' }) };
        if (entity === OrganizationMembership) return { findOne: vi.fn().mockResolvedValue({ id: 'member', role: 'OWNER', roles: ['OWNER'] }) };
        if (entity === AuthSession) return {
          create: (value: object) => value,
          save: vi.fn(async (value: object) => ({ ...value, id: 'session' })),
        };
        throw new Error('Unexpected repository');
      },
      transaction: async (callback: (manager: unknown) => Promise<unknown>) => callback(manager),
    };
    const jwt = new JwtService({ secret: 'synthetic-test-secret' });
    const service = new AuthService(
      { get: (_key: string, fallback?: string) => fallback } as ConfigService,
      jwt,
      {} as never,
      {} as never,
      { manager } as never,
    );

    const issued = await (service as any).createApplicationSession(user, 'workos', undefined, 'provider-session', 'staff');
    expect(jwt.verify(issued.accessToken)).toMatchObject({
      sub: 'operator', sid: 'session', authProvider: 'workos', authAudience: 'staff', organizationId: 'operator-org',
    });
  });
});
