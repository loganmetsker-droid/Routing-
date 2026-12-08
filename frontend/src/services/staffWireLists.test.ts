import type { ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiResponseInterceptor } from '../../../backend/src/common/api/api-response.interceptor';
import { listStaffBounces, listStaffLeads } from './staffMarketing';
import { listStaffOrganizations } from './staffOrganizations';
import { getStaffInvoiceStatus } from './staffRevenue';
import { startStaffSupportSession } from './staffSupport';

const { fetchResponse } = vi.hoisted(() => ({ fetchResponse: vi.fn() }));
vi.mock('./apiClient', async (load) => ({
  ...(await load<typeof import('./apiClient')>()), apiFetchResponse: fetchResponse,
}));

const org = '9eb45711-8c6e-4bc6-a222-7ad546420030';
const session = '62d4ae3e-6273-4ea0-86f4-1a89fe517050';
const now = new Date().toISOString();
const expiresAt = new Date(Date.now() + 14 * 60_000).toISOString();
const meta = { supportSession: { id: session, expiresAt }, limit: 50, nextCursor: null };

async function sendBackendResponse(dto: object) {
  const http = { getRequest: () => ({ headers: {}, requestId: 'synthetic-staff-wire-test' }),
    getResponse: () => ({ setHeader: () => undefined }) };
  const context = { getType: () => 'http', switchToHttp: () => http } as unknown as ExecutionContext;
  const payload = await lastValueFrom(new ApiResponseInterceptor().intercept(context, { handle: () => of(dto) }));
  fetchResponse.mockResolvedValueOnce({ json: async () => JSON.parse(JSON.stringify(payload)) });
}

async function openSupport() {
  await sendBackendResponse({ id: session, targetOrganizationId: org,
    expiresAt, capabilityToken: 'A'.repeat(43), workspaceAccessEnabled: false });
  return startStaffSupportSession(org, 'Review a synthetic support ticket');
}

describe('Staff reads through the real backend JSON interceptor', () => {
  beforeEach(() => fetchResponse.mockReset());

  it('renders a selectable organization page and preserves its cursor', async () => {
    const organizations = [{ id: org, name: 'Synthetic fleet' }];
    await sendBackendResponse({ organizations, nextCursor: org });
    await expect(listStaffOrganizations()).resolves.toEqual({ organizations, nextCursor: org });
  });

  it('restores a real lead collection and distinguishes a valid empty bounce collection', async () => {
    const leads = [{ id: 'lead-1', company: 'Synthetic fleet', status: 'new' }];
    await sendBackendResponse({ leads });
    await sendBackendResponse({ bounces: [] });
    await expect(listStaffLeads()).resolves.toEqual({ leads });
    await expect(listStaffBounces()).resolves.toEqual({ bounces: [] });
  });

  it('restores real bounce records with their lead reference', async () => {
    const bounces = [{ id: 'bounce-1', leadId: 'lead-1', messageId: 'message-1' }];
    await sendBackendResponse({ bounces });
    await expect(listStaffBounces()).resolves.toEqual({ bounces });
  });

  it('preserves independent paid and past-due evidence for the same company', async () => {
    const invoiceStatus = { state: 'available', checkedAt: now, mode: 'test', paidWindowDays: 45,
      paidCompanies: 1, pastDueCompanies: 1, unverifiedCompanies: 0, companies: [
        { organizationId: org, organizationName: 'Synthetic fleet',
          paid: { state: 'verified', invoiceId: 'in_paid', amountCents: 39900, invoiceDate: now },
          pastDue: { state: 'verified', invoiceId: 'in_due', amountCents: 5000, invoiceDate: now } },
      ],
    };
    await sendBackendResponse(invoiceStatus);
    await expect(getStaffInvoiceStatus()).resolves.toEqual(invoiceStatus);
    await sendBackendResponse({ ...invoiceStatus, pastDueCompanies: 0 });
    await expect(getStaffInvoiceStatus()).rejects.toThrow('incomplete or inconsistent');
  });

  it('rejects a truncated wire list instead of showing zero records or counts', async () => {
    const truncated = { items: [], total: 1 };
    for (const read of [listStaffLeads, listStaffBounces, getStaffInvoiceStatus]) {
      fetchResponse.mockResolvedValueOnce({ json: async () => ({ data: { state: 'available', ...truncated } }) });
      await expect(read()).rejects.toThrow(/did not match|incomplete or inconsistent/);
    }
  });

  it('decodes the operation-specific lists without dropping support metadata or cursors', async () => {
    const support = await openSupport();
    const activity = [{ id: 'audit-1', actorId: 'synthetic-staff', action: 'support_session.start',
      entityType: 'staff_support_session', entityId: session, createdAt: now }];
    const jobs = [{ id: 'job-1', customerName: 'Synthetic stop' }];
    const customers = [{ id: 'customer-1', name: 'Synthetic contact' }];
    const routes = [{ id: 'route-1', jobCount: 1 }];
    const exceptions = [{ id: 'exception-1', routeId: 'route-1', code: 'STOP_FAILED',
      status: 'OPEN', revision: 1, createdAt: now, updatedAt: now }];
    const drivers = [{ id: 'driver-1', firstName: 'Synthetic', lastName: 'Driver',
      employmentStatus: 'active', status: 'off_duty', currentVehicleId: null, updatedAt: now }];
    const vehicles = [{ id: 'vehicle-1', make: 'Synthetic', model: 'Van', year: 2026,
      vehicleType: 'van', status: 'available', updatedAt: now }];
    for (const [list, read] of [
      [{ activity }, support.readActivity], [{ jobs }, support.readJobs],
      [{ customers }, support.readCustomers], [{ routes }, support.readRoutes],
      [{ exceptions }, support.readExceptions], [{ drivers }, support.readDrivers], [{ vehicles }, support.readVehicles],
    ] as const) {
      await sendBackendResponse({ ...list, ...meta, nextCursor: 'cursor-2' });
      expect(await read('cursor-1')).toEqual({ ...list, ...meta, nextCursor: 'cursor-2' });
    }
  });

  it('decodes route detail jobs while keeping the linked stop list', async () => {
    const support = await openSupport();
    const detail = { route: { id: 'route-1' },
      jobs: [{ id: 'job-1', pickupAddress: 'Synthetic depot', deliveryAddress: 'Synthetic delivery' }],
      stops: [{ sequence: 1, jobId: 'job-1', status: 'PENDING', proofRequired: true,
        plannedArrival: null, actualArrival: null, actualDeparture: null }],
      limit: 100, truncated: false, stopLimit: 200, stopsTruncated: false, supportSession: meta.supportSession };
    await sendBackendResponse(detail);
    await expect(support.readRouteDetail('route-1')).resolves.toEqual(detail);
  });

  it.each([
    ['mismatched count', { items: [], total: 1 }],
    ['ambiguous list names', { items: [], total: 0, activity: [] }],
    ['non-array list', { items: null, total: 0 }],
  ])('revokes the local capability for %s instead of showing an empty list', async (_label, list) => {
    const support = await openSupport();
    fetchResponse.mockResolvedValueOnce({ json: async () => ({ data: { ...meta, ...list } }) });
    await expect(support.readActivity()).rejects.toThrow('bounded response');
    expect(support.isActive()).toBe(false);
    const before = fetchResponse.mock.calls.length;
    await expect(support.readActivity()).rejects.toThrow('no longer active');
    expect(fetchResponse.mock.calls.length).toBe(before);
  });

  it('does not accept a foreign session or unsafe audit fields from the real envelope', async () => {
    const support = await openSupport();
    await sendBackendResponse({ activity: [], ...meta,
      supportSession: { id: 'different-synthetic-session', expiresAt } });
    await expect(support.readActivity()).rejects.toThrow('active session');
    expect(support.isActive()).toBe(false);

    const next = await openSupport();
    await sendBackendResponse({ activity: [{ id: 'audit-1', actorId: 'synthetic-staff',
      action: 'support_session.start', entityType: 'staff_support_session', entityId: session,
      createdAt: now, newValue: { unsafe: 'only a fixture' } }], ...meta });
    await expect(next.readActivity()).rejects.toThrow('bounded response');
    expect(next.isActive()).toBe(false);
  });
});
