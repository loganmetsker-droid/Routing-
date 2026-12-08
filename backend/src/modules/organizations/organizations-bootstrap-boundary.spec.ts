import { describe, expect, it, vi } from 'vitest';
import { OrganizationsService } from './organizations.service';

describe('local bootstrap identity boundary', () => {
  it('does not reuse a WorkOS operator by matching email for password login', async () => {
    const membershipSave = vi.fn();
    const service = Object.assign(Object.create(OrganizationsService.prototype), {
      organizations: { findOne: vi.fn().mockResolvedValue({ id: 'operator-org', slug: 'default' }) },
      users: { findOne: vi.fn().mockResolvedValue({ id: 'operator', email: 'staff@example.test', authProvider: 'workos' }), save: vi.fn() },
      memberships: { findOne: vi.fn(), save: membershipSave },
    }) as OrganizationsService;

    await expect(service.ensureBootstrapOrganization('staff@example.test', 'Staff', ['OWNER']))
      .rejects.toThrow('cannot reuse a provider identity');
    expect(membershipSave).not.toHaveBeenCalled();
  });
});
