import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './apiClient';
import { listStaffBounces, listStaffLeads, updateStaffLeadStatus } from './staffMarketing';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./apiClient', async (load) => ({ ...(await load<typeof import('./apiClient')>()), apiFetchResponse: apiFetch }));

const response = (data: unknown) => ({ json: async () => ({ data, meta: {}, error: null }) });

describe('Trovan-only marketing API', () => {
  beforeEach(() => apiFetch.mockReset());

  it('reads only the guarded lead and bounce collections', async () => {
    apiFetch.mockResolvedValueOnce(response({ leads: [{ id: 'lead-1', status: 'new' }] }));
    apiFetch.mockResolvedValueOnce(response({ bounces: [{ id: 'bounce-1', leadId: 'lead-1' }] }));

    expect((await listStaffLeads()).leads[0].id).toBe('lead-1');
    expect((await listStaffBounces()).bounces[0].leadId).toBe('lead-1');
    expect(apiFetch).toHaveBeenNthCalledWith(1, '/api/marketing-leads', undefined);
    expect(apiFetch).toHaveBeenNthCalledWith(2, '/api/marketing-leads/postmark/bounces', undefined);
  });

  it('updates a lead through the guarded status endpoint', async () => {
    apiFetch.mockResolvedValueOnce(response({ lead: { id: 'lead-1', status: 'contacted' } }));

    expect((await updateStaffLeadStatus('lead-1', 'contacted')).lead.status).toBe('contacted');
    expect(apiFetch).toHaveBeenCalledWith('/api/marketing-leads/lead-1', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'contacted' }),
    });
  });

  it('preserves operator denial and failed writes for the UI', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError('Forbidden', 403));
    await expect(listStaffLeads()).rejects.toMatchObject({ status: 403 });
    apiFetch.mockRejectedValueOnce(new ApiError('Unavailable', 503));
    await expect(updateStaffLeadStatus('lead-1', 'closed')).rejects.toMatchObject({ status: 503 });
  });
});
