import { describe, expect, it, vi } from 'vitest';
import { JwtStrategy } from './jwt.strategy';
import { authenticateSocket } from '../../../common/websocket/socket-auth.util';

describe('Concurrent revocation versus heartbeat', () => {
  for (const transport of ['http', 'socket']) {
    for (const revokedDuringRead of [false, true]) {
      it(`${transport} preserves revocation (race=${revokedDuringRead})`, async () => {
        const stored: any = { id: 'session', userId: 'user', organizationId: 'org', revokedAt: null };
        const repository: any = {
          manager: { getRepository: (entity: any) => ({ findOne: async () => entity.name === 'AppUser' ? { id: 'user', isActive: true, email: 'test@example.test' } : entity.name === 'OrganizationMembership' ? { id: 'membership', roles: ['VIEWER'], role: 'VIEWER' } : null }) },
          findOne: vi.fn(async () => {
            const snapshot = { ...stored };
            if (revokedDuringRead) stored.revokedAt = new Date();
            return snapshot;
          }),
          save: vi.fn(() => { throw new Error('Full session save would resurrect revoked state'); }),
          update: vi.fn(async (where, patch) => {
            expect(where.revokedAt._type).toBe('isNull');
            expect(Object.keys(patch)).toEqual(['lastSeenAt']);
            if (stored.revokedAt) return { affected: 0 };
            Object.assign(stored, patch);
            return { affected: 1 };
          }),
        };
        const payload = { sub: 'user', sid: 'session', email: 'test@example.test', organizationId: 'org' };
        const strategy = Object.assign(Object.create(JwtStrategy.prototype), {
          configService: { get: () => 'true' }, authSessions: repository,
        });
        const result = transport === 'http' ? strategy.validate({}, payload) : authenticateSocket(
          { verifyAsync: async () => payload } as any,
          { handshake: { auth: { token: 'test-token' }, headers: {}, query: {} } } as any,
          repository,
        );
        if (revokedDuringRead) {
          await expect(result).rejects.toThrow('expired');
          expect(stored.revokedAt).toBeInstanceOf(Date);
        } else {
          await expect(result).resolves.toMatchObject({ userId: 'user' });
          expect(stored.lastSeenAt).toBeInstanceOf(Date);
        }
        expect(repository.save).not.toHaveBeenCalled();
      });
    }
  }
});
