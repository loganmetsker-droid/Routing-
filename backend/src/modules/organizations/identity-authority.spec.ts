import { OrganizationsService } from './organizations.service';

describe('approved WorkOS identity mapping', () => {
  function fixture() {
    const user = { id: 'u', authProvider: 'workos', externalId: 'wu', isActive: true };
    const org = { id: 'o', settings: { identity: { workosOrganizationId: 'wo' } } };
    const membership = { id: 'm', role: 'VIEWER', roles: ['VIEWER'] };
    const users = { find: vi.fn(async () => [user]), save: vi.fn() };
    const organizations = { find: vi.fn(async () => [org]), save: vi.fn(), manager: { getRepository: () => ({ findOne: vi.fn(async () => null) }) } };
    const memberships = { findOne: vi.fn(async () => membership), save: vi.fn() };
    const service = Object.assign(Object.create(OrganizationsService.prototype), { users, organizations, memberships });
    const options = { authProvider: 'workos', externalUserId: 'wu', providerOrganizationId: 'wo', displayName: 'Test', email: 'changed@example.test', requestedRoles: ['ADMIN'] };
    return { service, user, org, membership, users, organizations, memberships, options };
  }
  it('uses immutable identity and local roles without login writes', async () => {
    const f = fixture();
    expect(await f.service.provisionIdentityUser(f.options)).toMatchObject({ membership: { roles: ['VIEWER'] } });
    expect(f.users.find).toHaveBeenCalledWith({ where: { authProvider: 'workos', externalId: 'wu' } });
    expect(f.memberships.findOne).toHaveBeenCalledWith({ where: { organizationId: 'o', userId: 'u' } });
    for (const repo of [f.users, f.organizations, f.memberships]) expect(repo.save).not.toHaveBeenCalled();
  });
  it('denies unknown or missing organization instead of rebinding the existing tenant', async () => {
    const f = fixture();
    for (const providerOrganizationId of ['foreign', undefined]) await expect(f.service.provisionIdentityUser({ ...f.options, providerOrganizationId })).rejects.toThrow();
    expect(f.org.settings.identity.workosOrganizationId).toBe('wo');
    expect(f.organizations.save).not.toHaveBeenCalled();
  });
  it('does not reactivate suspended users or auto-create memberships', async () => {
    const f = fixture(); f.user.isActive = false;
    await expect(f.service.provisionIdentityUser(f.options)).rejects.toThrow();
    expect(f.user.isActive).toBe(false);
    f.user.isActive = true; f.memberships.findOne.mockResolvedValue(null);
    await expect(f.service.provisionIdentityUser(f.options)).rejects.toThrow();
    expect(f.memberships.save).not.toHaveBeenCalled();
  });
  it('rejects a suspended organization before issuing a WorkOS session', async () => {
    const f = fixture();
    f.organizations.manager.getRepository = () => ({ findOne: vi.fn(async () => ({ organizationId: 'o', status: 'suspended' })) });
    await expect(f.service.provisionIdentityUser(f.options)).rejects.toThrow('Customer service is unavailable');
    expect(f.organizations.save).not.toHaveBeenCalled();
  });
  it('fails closed on duplicate external organization mappings', async () => {
    const f = fixture(); f.organizations.find.mockResolvedValue([f.org, { ...f.org, id: 'other' }]);
    await expect(f.service.provisionIdentityUser(f.options)).rejects.toThrow();
  });
  it('does not bootstrap a first owner from provider identity, email or claimed roles', async () => {
    const f = fixture();
    f.users.find.mockResolvedValue([]);
    f.organizations.find.mockResolvedValue([]);
    await expect(f.service.provisionIdentityUser({ ...f.options, requestedRoles: ['OWNER', 'ADMIN'] }))
      .rejects.toThrow('approved onboarding');
    expect(f.memberships.findOne).not.toHaveBeenCalled();
    for (const repo of [f.users, f.organizations, f.memberships]) expect(repo.save).not.toHaveBeenCalled();
  });
  it('rejects tenant rebinding from ordinary organization settings', async () => {
    const f = fixture();
    f.organizations.findOne = vi.fn(async () => f.org);
    await expect(f.service.updateCurrentSettings('o', 'u', { workosOrganizationId: 'foreign' })).rejects.toThrow('operator onboarding');
    expect(f.organizations.save).not.toHaveBeenCalled();
    expect(f.org.settings.identity.workosOrganizationId).toBe('wo');
  });
});
