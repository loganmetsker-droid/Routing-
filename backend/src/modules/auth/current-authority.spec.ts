import { readCurrentAuthority } from './current-authority';
import { AppUser } from '../organizations/entities/app-user.entity';
import { JwtStrategy } from './strategies/jwt.strategy';
import { AuthService } from './auth.service';

describe('current local authority', () => {
  function fixture() {
    const user = { id: 'u', isActive: true, email: 'current@example.test' };
    const membership = { id: 'm', role: 'VIEWER', roles: ['VIEWER'] };
    const manager: any = { getRepository: (entity: any) => ({ findOne: vi.fn(async () => entity === AppUser ? user : entity.name === 'OrganizationMembership' ? membership : null) }) };
    return { user, membership, manager };
  }
  it('checks authority without touching lastSeenAt on passive probes and refuses revoked sessions', async () => {
    const f = fixture();
    const session = { id: 's', organizationId: 'o' };
    const authSessions = { manager: f.manager, findOne: vi.fn().mockResolvedValue(session), update: vi.fn() };
    const strategy = Object.assign(Object.create(JwtStrategy.prototype), { authSessions });
    const req = { method: 'GET', route: { path: '/api/auth/session-status' } };
    const payload = { sub: 'u', sid: 's', organizationId: 'o', email: 'user@example.test' };
    await expect(strategy.validate(req, payload)).resolves.toMatchObject({ sessionId: 's' });
    f.user.isActive = false;
    await expect(strategy.validate(req, payload)).rejects.toThrow('membership');
    f.user.isActive = true;
    authSessions.findOne.mockResolvedValueOnce(session).mockResolvedValueOnce(null);
    await expect(strategy.validate(req, payload)).rejects.toThrow('expired');
    expect(authSessions.update).not.toHaveBeenCalled();
  });
  it('uses downgraded local roles instead of stale administrator claims', async () => {
    const f = fixture();
    const strategy = Object.assign(Object.create(JwtStrategy.prototype), {
      configService: { get: () => 'true' },
      authSessions: { manager: f.manager, findOne: async () => ({ id: 's', organizationId: 'o' }), update: async () => ({ affected: 1 }) },
    });
    expect(await strategy.validate({}, { sub: 'u', sid: 's', organizationId: 'o', email: 'old@example.test', roles: ['ADMIN'] })).toMatchObject({ roles: ['VIEWER'], email: f.user.email, membershipId: 'm' });
    f.user.isActive = false;
    await expect(strategy.validate({}, { sub: 'u', sid: 's', organizationId: 'o', email: 'old@example.test' })).rejects.toThrow('membership');
  });
  it('rejects a staff-looking bearer when its stored session was issued by local password auth', async () => {
    const f = fixture();
    const strategy = Object.assign(Object.create(JwtStrategy.prototype), {
      authSessions: {
        manager: f.manager,
        findOne: async () => ({ id: 's', organizationId: 'o', authProvider: 'local-config' }),
        update: async () => ({ affected: 1 }),
      },
    });
    await expect(strategy.validate({}, {
      sub: 'u', sid: 's', organizationId: 'o', email: 'staff@example.test',
      authProvider: 'workos', authAudience: 'staff',
    })).rejects.toThrow('provider mismatch');
  });
  it('denies missing membership, unknown roles and unavailable authorization storage', async () => {
    const f = fixture();
    f.membership.roles = [];
    await expect(readCurrentAuthority(f.manager, 'u', 'o')).rejects.toThrow('membership');
    f.membership.roles = ['SUPERUSER'];
    await expect(readCurrentAuthority(f.manager, 'u', 'o')).rejects.toThrow('membership');
    f.manager.getRepository = () => ({ findOne: async () => null });
    await expect(readCurrentAuthority(f.manager, 'u', 'o')).rejects.toThrow('membership');
    f.manager.getRepository = () => { throw new Error('offline'); };
    await expect(readCurrentAuthority(f.manager, 'u', 'o')).rejects.toThrow('membership');
  });
  it('denies an existing session when its organization is suspended', async () => {
    const f = fixture();
    f.manager.getRepository = (entity: any) => ({ findOne: async () =>
      entity.name === 'AppUser' ? f.user :
      entity.name === 'OrganizationMembership' ? f.membership :
      { organizationId: 'o', status: 'suspended' },
    });
    await expect(readCurrentAuthority(f.manager, 'u', 'o')).rejects.toThrow('unavailable');
  });
  it('revokes only the current session before provider logout even when the provider fails', async () => {
    const update = vi.fn().mockResolvedValue({ affected: 1 });
    const service = Object.assign(Object.create(AuthService.prototype), {
      authSessions: { findOne: async () => ({ id: 's', authProvider: 'workos', providerSessionId: 'ws' }), update },
      workosService: { getLogoutUrl: () => { expect(update).toHaveBeenCalledWith({ id: 's', userId: 'u' }, { revokedAt: expect.any(Date) }); throw new Error('provider unavailable'); } },
    });
    await expect(service.getLogoutUrl('s', 'u')).rejects.toThrow('provider unavailable');
  });

  it('rejects a copied token after logout and cannot disable the session check with configuration', async () => {
    const f = fixture();
    const stored = { id: 's', organizationId: 'o', revokedAt: null as Date | null };
    const repository = { manager: f.manager, findOne: async () => stored, update: async (_where: unknown, patch: any) => { Object.assign(stored, patch); return { affected: 1 }; } };
    const service = Object.assign(Object.create(AuthService.prototype), { authSessions: repository });
    const strategy = Object.assign(Object.create(JwtStrategy.prototype), { configService: { get: () => 'false' }, authSessions: repository });
    const payload = { sub: 'u', sid: 's', organizationId: 'o', email: 'user@example.test' };
    await expect(strategy.validate({}, payload)).resolves.toMatchObject({ userId: 'u' });
    await service.getLogoutUrl('s', 'u');
    await expect(strategy.validate({}, payload)).rejects.toThrow('expired');
    await expect(service.getLogoutUrl('s', 'u')).resolves.toBeNull();
  });
});
