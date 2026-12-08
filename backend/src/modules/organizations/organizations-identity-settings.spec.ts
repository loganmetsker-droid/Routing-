import { describe, expect, it, vi } from 'vitest';
import { OrganizationsService } from './organizations.service';
import { UpdateOrganizationSettingsDto } from './dto/update-organization-settings.dto';

const makeService = () => {
  const organization = {
    id: 'org-1',
    settings: { identity: { workosOrganizationId: 'org_workos_1' } },
  };
  const save = vi.fn().mockResolvedValue(organization);
  const service = Object.assign(Object.create(OrganizationsService.prototype), {
    organizations: {
      findOne: vi.fn().mockResolvedValue(organization),
      save,
    },
    memberships: { findOne: vi.fn().mockResolvedValue({ organizationId: 'org-1', userId: 'user-1' }) },
  }) as OrganizationsService;
  return { organization, save, service };
};

describe('customer settings identity boundary', () => {
  it.each([
    ['workosOrganizationId', 'org_workos_1'],
    ['workosConnectionId', 'conn_customer_1'],
    ['domainVerificationStatus', 'verified'],
    ['ssoEnforced', true],
    ['mfaEnforced', true],
  ] as const)('rejects a customer write to %s without persisting', async (field, value) => {
    const { save, service } = makeService();
    await expect(service.updateCurrentSettings('org-1', 'user-1', {
      [field]: value,
    } as UpdateOrganizationSettingsDto)).rejects.toThrow('managed by Trovan through WorkOS');
    expect(save).not.toHaveBeenCalled();
  });

  it('still saves ordinary customer settings without changing identity metadata', async () => {
    const { organization, save, service } = makeService();
    await service.updateCurrentSettings('org-1', 'user-1', { brandName: 'New Brand' });
    expect(save).toHaveBeenCalledOnce();
    expect(organization.settings).toEqual(expect.objectContaining({
      branding: expect.objectContaining({ brandName: 'New Brand' }),
      identity: { workosOrganizationId: 'org_workos_1' },
    }));
  });
});
