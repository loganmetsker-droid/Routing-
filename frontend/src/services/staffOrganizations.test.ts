import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './apiClient';
import {
  billingLabel, changeStaffServiceAccess, getStaffOrganization, listStaffOrganizations,
} from './staffOrganizations';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./apiClient', async (load) => ({ ...(await load<typeof import('./apiClient')>()), apiFetchResponse: apiFetch }));

const response = (data: unknown) => ({ json: async () => ({ data, meta: {}, error: null }) });

describe('staff organization API', () => {
  beforeEach(() => apiFetch.mockReset());

  it('reads the first and next pages without treating billing as paid', async () => {
    apiFetch.mockResolvedValueOnce(response({ organizations: [{ id: 'one', billing: { state: 'unknown', source: 'not_refreshed' } }], nextCursor: 'one' }));
    const page = await listStaffOrganizations();
    expect(page.organizations[0].billing.state).toBe('unknown');
    expect(billingLabel(page.organizations[0].billing)).toBe('Not refreshed');
    expect(apiFetch).toHaveBeenCalledWith('/api/staff/organizations', undefined);
    apiFetch.mockResolvedValueOnce(response({ organizations: [], nextCursor: null }));
    await listStaffOrganizations('one');
    expect(apiFetch).toHaveBeenLastCalledWith('/api/staff/organizations?after=one', undefined);
  });

  it('reads Stripe evidence only from the selected organization detail', async () => {
    apiFetch.mockResolvedValueOnce(response({ id: 'org-id', billing: { state: 'paid', source: 'stripe_live' } }));
    expect((await getStaffOrganization('org-id')).billing.state).toBe('paid');
    expect(apiFetch).toHaveBeenCalledWith('/api/staff/organizations/org-id', undefined);
  });

  it('sends the expected version and reason for a service change', async () => {
    apiFetch.mockResolvedValueOnce(response({ status: 'suspended', version: 4 }));
    await expect(changeStaffServiceAccess('org-id', 'suspended', 3, 'Owner requested pause')).resolves.toEqual({ status: 'suspended', version: 4 });
    expect(apiFetch).toHaveBeenCalledWith('/api/staff/organizations/org-id/service-access', {
      method: 'PATCH', body: JSON.stringify({ status: 'suspended', expectedVersion: 3, reason: 'Owner requested pause' }),
    });
  });

  it('preserves access denial and stale-version failures for the UI', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError('Forbidden', 403));
    await expect(listStaffOrganizations()).rejects.toMatchObject({ status: 403 });
    apiFetch.mockRejectedValueOnce(new ApiError('Conflict', 409));
    await expect(changeStaffServiceAccess('org-id', 'active', 0, 'Manual review complete')).rejects.toMatchObject({ status: 409 });
  });

  it('keeps missing or stale billing evidence unknown', () => {
    expect(billingLabel({ state: 'unknown', source: 'provider_unavailable', checkedAt: null })).toBe('Unknown');
    expect(billingLabel({ state: 'unknown', source: 'payment_unverified', checkedAt: null })).toBe('Payment unverified');
    expect(billingLabel({ state: 'paid', source: 'stripe_live', checkedAt: null })).toBe('Stripe payment verified');
    expect(billingLabel({ state: 'past_due', source: 'stripe_live', checkedAt: null })).toBe('Past due invoice');
    expect(billingLabel({ state: 'unpaid', source: 'stripe_live', checkedAt: null })).toBe('Open / unpaid invoice');
  });
});
