import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { PlatformService } from './platform.service';

describe('API-key service suspension', () => {
  const secret = 'trovan_prefix_secret';
  function fixture(state: 'active' | 'suspended' | null) {
    const findServiceAccess = vi.fn(async () => state ? { organizationId: 'org-1', status: state } : null);
    const update = vi.fn(async () => ({ affected: 1 }));
    const key = { id: 'key-1', organizationId: 'org-1', keyHash: createHash('sha256').update(secret).digest('hex'), revokedAt: null, scopes: ['jobs:read'] };
    const apiKeys = {
      findOne: vi.fn(async () => key),
      update,
      manager: { getRepository: () => ({ findOne: findServiceAccess }) },
    };
    const service = new PlatformService(apiKeys as any, {} as any, {} as any, { get: () => '' } as any);
    return { service, update, findServiceAccess };
  }

  it('accepts an active organization and preserves API-key usage tracking', async () => {
    const f = fixture('active');
    await expect(f.service.authenticateApiKey(secret)).resolves.toMatchObject({ id: 'key-1', organizationId: 'org-1' });
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it('rejects an existing key while service is suspended without recording usage', async () => {
    const f = fixture('suspended');
    await expect(f.service.authenticateApiKey(secret)).resolves.toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });

  it('fails closed when service-access storage is unavailable', async () => {
    const f = fixture(null);
    f.findServiceAccess.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(f.service.authenticateApiKey(secret)).resolves.toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });
});
