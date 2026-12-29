import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './apiClient';
import { startStaffSupportSession } from './staffSupport';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./apiClient', async (load) => ({ ...(await load<typeof import('./apiClient')>()), apiFetchResponse: apiFetch }));

const organizationId = '9eb45711-8c6e-4bc6-a222-7ad546420030';
const sessionId = '62d4ae3e-6273-4ea0-86f4-1a89fe517050';
const token = 'A'.repeat(43);
const response = (data: unknown) => ({ json: async () => ({ data, meta: {}, error: null }) });
const started = (overrides: Record<string, unknown> = {}) => ({
  id: sessionId, targetOrganizationId: organizationId, capabilityToken: token,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), workspaceAccessEnabled: false,
  ...overrides,
});
const supportMeta = () => ({ id: sessionId, expiresAt: new Date(Date.now() + 14 * 60_000).toISOString() });

describe('staff support capability client', () => {
  beforeEach(() => apiFetch.mockReset());

  it('honors the shortest confirmed deadline, even after a later reply repeats the original expiry', async () => {
    vi.useFakeTimers();
    try {
      const original = started();
      const earlier = new Date(Date.now() + 3_000).toISOString();
      apiFetch.mockResolvedValueOnce(response(original))
        .mockResolvedValueOnce(response({ supportSession: { id: sessionId, expiresAt: earlier } }))
        .mockResolvedValueOnce(response({ jobs: [], limit: 50,
          supportSession: { id: sessionId, expiresAt: original.expiresAt } }));
      const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
      await support.checkAvailability();
      await support.readJobs();
      expect(support.expiresAt).toBe(earlier);
      vi.advanceTimersByTime(2_999);
      expect(support.isActive()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(support.isActive()).toBe(false);
      await expect(support.readJobs()).rejects.toThrow('no longer active');
      expect(apiFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still rejects a server deadline later than the documented session', async () => {
    const original = started();
    apiFetch.mockResolvedValueOnce(response(original))
      .mockResolvedValueOnce(response({ supportSession: { id: sessionId,
        expiresAt: new Date(Date.parse(original.expiresAt) + 1).toISOString() } }));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    await expect(support.checkAvailability()).rejects.toThrow('did not match the active session');
    expect(support.isActive()).toBe(false);
  });

  it('checks availability with the target-bound capability and discards it if the server cannot confirm access', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ supportSession: supportMeta() }));
    await expect(support.checkAvailability()).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}?availabilityFor=${organizationId}`,
      { headers: { 'x-trovan-support-capability': token } },
    );
    apiFetch.mockRejectedValueOnce(new ApiError('Unavailable', 503));
    await expect(support.checkAvailability()).rejects.toMatchObject({ status: 503 });
    expect(support.isActive()).toBe(false);
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('rejects a scoped response that arrives after the local session closes', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    let reply!: (value: unknown) => void;
    apiFetch.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    const pending = support.readJobs();
    const rejection = expect(pending).rejects.toThrow('no longer active');
    apiFetch.mockResolvedValueOnce(response({ id: sessionId, revokedAt: new Date().toISOString() }));
    await support.end();
    reply(response({ jobs: [], limit: 50, supportSession: supportMeta() }));
    await rejection;
  });

  it('keeps the one-time capability inside a target-bound handle and reads only scoped APIs', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    apiFetch.mockResolvedValueOnce(response({ organization: { id: organizationId, name: 'Customer Co.' }, supportSession: supportMeta() }));
    apiFetch.mockResolvedValueOnce(response({ jobs: [], supportSession: supportMeta(), limit: 50 }));
    apiFetch.mockResolvedValueOnce(response({ customers: [], supportSession: supportMeta(), limit: 50 }));
    apiFetch.mockResolvedValueOnce(response({ routes: [], supportSession: supportMeta(), limit: 50 }));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    expect(JSON.stringify(support)).not.toContain(token);
    expect(await support.readProfile()).toMatchObject({ organization: { id: organizationId } });
    expect(await support.readJobs()).toMatchObject({ jobs: [], limit: 50 });
    expect(await support.readCustomers()).toMatchObject({ customers: [], limit: 50 });
    expect(await support.readRoutes()).toMatchObject({ routes: [], limit: 50 });
    expect(apiFetch).toHaveBeenNthCalledWith(1, '/api/staff/support-sessions', {
      method: 'POST', body: JSON.stringify({ organizationId, reason: 'Investigate ticket 5432' }),
    });
    for (const [index, suffix] of ['profile', 'jobs', 'customers', 'routes'].entries()) {
      expect(apiFetch).toHaveBeenNthCalledWith(index + 2,
        `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/${suffix}`,
        { headers: { 'x-trovan-support-capability': token } });
    }
  });

  it('reads only bounded support activity and discards the capability on an unsafe audit projection', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate activity ticket 5432');
    const when = new Date().toISOString();
    apiFetch.mockResolvedValueOnce(response({ activity: [{ id: 'log-1', actorId: 'staff-1',
      action: 'support_customer.rename', entityType: 'customer', entityId: 'customer-1', createdAt: when }],
    supportSession: supportMeta(), limit: 50, nextCursor: null }));
    expect((await support.readActivity()).activity).toMatchObject([{ action: 'support_customer.rename' }]);
    expect(apiFetch).toHaveBeenNthCalledWith(2,
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/activity`,
      { headers: { 'x-trovan-support-capability': token } });
    apiFetch.mockResolvedValueOnce(response({ activity: [{ id: 'log-2', actorId: 'staff-1',
      action: 'support_customer.rename', entityType: 'customer', entityId: 'customer-1',
      createdAt: when, newValue: { secret: 'never-show' } }],
    supportSession: supportMeta(), limit: 50, nextCursor: null }));
    await expect(support.readActivity()).rejects.toThrow('bounded response');
    await expect(support.readActivity()).rejects.toThrow('no longer active');
  });

  it('reads driver and vehicle rosters through only the active target capability', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate fleet support ticket');
    apiFetch.mockResolvedValueOnce(response({ drivers: [{ id: 'driver-1', firstName: 'A', lastName: 'B',
      employmentStatus: 'active', status: 'off_duty', currentVehicleId: null, updatedAt: new Date().toISOString() }],
      supportSession: supportMeta(), limit: 50, nextCursor: null }));
    expect((await support.readDrivers()).drivers[0].id).toBe('driver-1');
    apiFetch.mockResolvedValueOnce(response({ vehicles: [{ id: 'vehicle-1', make: 'Ford', model: 'Transit', year: 2026,
      vehicleType: 'van', status: 'available', updatedAt: new Date().toISOString() }],
      supportSession: supportMeta(), limit: 50, nextCursor: null }));
    expect((await support.readVehicles()).vehicles[0].id).toBe('vehicle-1');
    expect(apiFetch).toHaveBeenNthCalledWith(2,
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/drivers`,
      { headers: { 'x-trovan-support-capability': token } });
    expect(apiFetch).toHaveBeenNthCalledWith(3,
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/vehicles`,
      { headers: { 'x-trovan-support-capability': token } });
    apiFetch.mockResolvedValueOnce(response({ drivers: [{ id: 'driver-2', email: 'leak@example.test' }],
      supportSession: supportMeta(), limit: 50, nextCursor: null }));
    await expect(support.readDrivers()).rejects.toThrow('bounded response');
    await expect(support.readVehicles()).rejects.toThrow('no longer active');
  });

  it('reads only bounded, classified unresolved exceptions and rejects free-text leakage', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate route exception ticket');
    const updatedAt = new Date().toISOString();
    apiFetch.mockResolvedValueOnce(response({ exceptions: [{ id: 'exception-1', routeId: null,
      code: 'STOP_FAILED', status: 'OPEN', revision: 1, createdAt: updatedAt, updatedAt }],
    supportSession: supportMeta(), limit: 50, nextCursor: null }));
    expect((await support.readExceptions()).exceptions).toMatchObject([{ code: 'STOP_FAILED' }]);
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/exceptions`,
      { headers: { 'x-trovan-support-capability': token } },
    );
    apiFetch.mockResolvedValueOnce(response({ exceptions: [{ id: 'exception-2', routeId: null,
      code: 'OTHER', status: 'ACKNOWLEDGED', revision: 1, createdAt: updatedAt, updatedAt,
      message: 'Private access instructions' }], supportSession: supportMeta(), limit: 50, nextCursor: null }));
    await expect(support.readExceptions()).rejects.toThrow('bounded response');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('acknowledges only with the active target capability and verifies the changed revision', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate route exception ticket');
    const updatedAt = new Date().toISOString();
    apiFetch.mockResolvedValueOnce(response({ exception: { id: 'exception-1', routeId: 'route-1',
      code: 'STOP_FAILED', status: 'ACKNOWLEDGED', revision: 2, createdAt: updatedAt, updatedAt },
    supportSession: supportMeta() }));
    expect(await support.acknowledgeException('exception-1', 1)).toMatchObject({ status: 'ACKNOWLEDGED', revision: 2 });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/exceptions/exception-1/acknowledge`,
      { method: 'PATCH', body: JSON.stringify({ expectedRevision: 1 }),
        headers: { 'x-trovan-support-capability': token } },
    );
    apiFetch.mockResolvedValueOnce(response({ exception: { id: 'exception-1', routeId: 'route-1',
      code: 'STOP_FAILED', status: 'OPEN', revision: 2, createdAt: updatedAt, updatedAt },
    supportSession: supportMeta() }));
    await expect(support.acknowledgeException('exception-1', 1)).rejects.toThrow('did not match');
    await expect(support.readExceptions()).rejects.toThrow('no longer active');
  });

  it('assigns an initial route driver only through the target capability and rejects mismatched mutation readback', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate route assignment ticket');
    const expectedUpdatedAt = new Date('2026-11-12T12:00:00.000Z').toISOString();
    const updatedAt = new Date('2026-11-12T12:01:00.000Z').toISOString();
    apiFetch.mockResolvedValueOnce(response({ route: { id: 'route-1', driverId: 'driver-1',
      vehicleId: 'vehicle-1', status: 'assigned', workflowStatus: 'ready_for_dispatch', updatedAt },
    supportSession: supportMeta() }));
    await expect(support.assignInitialRouteDriver('route-1', expectedUpdatedAt, 'driver-1'))
      .resolves.toMatchObject({ id: 'route-1', driverId: 'driver-1' });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/routes/route-1/driver`,
      { method: 'PATCH', headers: { 'x-trovan-support-capability': token },
        body: JSON.stringify({ driverId: 'driver-1', expectedUpdatedAt }) },
    );
    expect(JSON.stringify(support)).not.toContain(token);
    apiFetch.mockResolvedValueOnce(response({ route: { id: 'route-1', driverId: 'driver-2',
      vehicleId: 'vehicle-1', status: 'assigned', workflowStatus: 'ready_for_dispatch', updatedAt },
    supportSession: supportMeta() }));
    await expect(support.assignInitialRouteDriver('route-1', expectedUpdatedAt, 'driver-1'))
      .rejects.toThrow('did not match');
    await expect(support.readRouteDetail('route-1')).rejects.toThrow('no longer active');
  });

  it('uses only the active target capability for later list pages and rejects a repeated cursor', async () => {
    const cursor = 'eyJ1cGRhdGVkQXQiOiIyMDI2LTEwLTAxVDEyOjAwOjAwLjAwMFoiLCJpZCI6IjllYjQ1NzExLThjNmUtNGJjNi1hMjIyLTdhZDU0NjQyMDAzMCJ9';
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ jobs: [{ id: 'job-1' }],
      supportSession: supportMeta(), limit: 50, nextCursor: cursor }));
    expect((await support.readJobs()).nextCursor).toBe(cursor);
    apiFetch.mockResolvedValueOnce(response({ jobs: [{ id: 'job-2' }],
      supportSession: supportMeta(), limit: 50, nextCursor: null }));
    expect((await support.readJobs(cursor)).jobs).toEqual([{ id: 'job-2' }]);
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/jobs?after=${cursor}`,
      { headers: { 'x-trovan-support-capability': token } },
    );
    await expect(support.readRoutes('../other-org')).rejects.toThrow('Invalid support list cursor');
    apiFetch.mockResolvedValueOnce(response({ routes: [],
      supportSession: supportMeta(), limit: 50, nextCursor: cursor }));
    await expect(support.readRoutes(cursor)).rejects.toThrow('bounded response');
    await expect(support.readCustomers()).rejects.toThrow('no longer active');
  });

  it('rejects a mismatched target or a response claiming general workspace access', async () => {
    apiFetch.mockResolvedValueOnce(response(started({ targetOrganizationId: 'other' })));
    await expect(startStaffSupportSession(organizationId, 'Investigate ticket 5432')).rejects.toThrow();
    apiFetch.mockResolvedValueOnce(response(started({ workspaceAccessEnabled: true })));
    await expect(startStaffSupportSession(organizationId, 'Investigate ticket 5432')).rejects.toThrow();
  });

  it('clears local capability before ending and refuses further reads even if revocation fails', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockRejectedValueOnce(new ApiError('Unavailable', 503));
    apiFetch.mockResolvedValueOnce(response({ id: sessionId, targetOrganizationId: organizationId, revokedAt: null }));
    await expect(support.end()).rejects.toMatchObject({ status: 503 });
    await expect(support.readProfile()).rejects.toThrow('no longer active');
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(apiFetch).toHaveBeenNthCalledWith(2, `/api/staff/support-sessions/${sessionId}`,
      { method: 'DELETE', keepalive: true, redirect: 'error' });
    expect(apiFetch).toHaveBeenLastCalledWith(`/api/staff/support-sessions/${sessionId}`,
      { method: 'GET', cache: 'no-store', redirect: 'error' });
  });

  it('confirms a dropped exit response by reading the same target, without another mutation or capability', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    let decline!: (reason: unknown) => void;
    apiFetch.mockImplementationOnce(() => new Promise((_, reject) => { decline = reject; }));
    apiFetch.mockResolvedValueOnce(response({ id: sessionId, targetOrganizationId: organizationId, revokedAt: new Date().toISOString() }));
    const ending = support.end();
    expect(support.end()).toBe(ending);
    // Only the bodyless, capability-free revocation may outlive page navigation.
    expect(apiFetch).toHaveBeenNthCalledWith(2, `/api/staff/support-sessions/${sessionId}`,
      { method: 'DELETE', keepalive: true, redirect: 'error' });
    await expect(support.readProfile()).rejects.toThrow('no longer active');
    decline(new ApiError('Unavailable', 503));
    await expect(ending).resolves.toBeUndefined();
    await expect(support.end()).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(apiFetch).toHaveBeenLastCalledWith(`/api/staff/support-sessions/${sessionId}`,
      { method: 'GET', cache: 'no-store', redirect: 'error' });
  });

  it('leaves the capability inactive if confirmation is misbound or an explicit denial occurs', async () => {
    for (const [error, target] of [[503, 'other-organization'], [403, organizationId]] as const) {
      apiFetch.mockReset();
      apiFetch.mockResolvedValueOnce(response(started()));
      const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
      apiFetch.mockRejectedValueOnce(new ApiError('Refused', error));
      apiFetch.mockResolvedValueOnce(response({ id: sessionId, targetOrganizationId: target, revokedAt: new Date().toISOString() }));
      await expect(support.end()).rejects.toMatchObject({ status: error });
      expect(support.isActive()).toBe(false);
      expect(apiFetch).toHaveBeenCalledTimes(error === 403 ? 2 : 3);
    }
  });

  it('requires matching revocation readback before claiming the session ended', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ id: 'other', revokedAt: new Date().toISOString() }));
    await expect(support.end()).rejects.toThrow('revocation could not be confirmed');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('invalidates a capability on access denial or mismatched readback', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockRejectedValueOnce(new ApiError('Forbidden', 403));
    await expect(support.readJobs()).rejects.toMatchObject({ status: 403 });
    await expect(support.readProfile()).rejects.toThrow('no longer active');

    apiFetch.mockResolvedValueOnce(response(started()));
    const second = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ organization: { id: 'other' }, supportSession: supportMeta() }));
    await expect(second.readProfile()).rejects.toThrow('did not match');
    await expect(second.readCustomers()).rejects.toThrow('no longer active');
  });

  it('rejects malformed or over-limit route results before showing staff data', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ routes: Array.from({ length: 51 }, () => ({ id: 'route' })),
      supportSession: supportMeta(), limit: 50 }));
    await expect(support.readRoutes()).rejects.toThrow('bounded response');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('reads only the selected support route and invalidates on a mismatched detail', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ route: { id: 'route-1', workflowStatus: 'planned', jobCount: 1 },
      jobs: [{ id: 'job-1', customerName: 'Warehouse One', status: 'planned', priority: 'normal',
        pickupAddress: 'Depot', deliveryAddress: 'Warehouse', timeWindowStart: null, timeWindowEnd: null,
        assignedRouteId: 'route-1', updatedAt: new Date().toISOString() }],
      stops: [{ sequence: 1, jobId: 'job-1', status: 'ARRIVED', proofRequired: false,
        plannedArrival: null, actualArrival: '2026-11-16T12:00:00.000Z', actualDeparture: null }],
      stopLimit: 200, stopsTruncated: false,
      limit: 100, truncated: false, supportSession: supportMeta() }));
    await expect(support.readRouteDetail('route-1')).resolves.toMatchObject({
      route: { id: 'route-1' }, jobs: [{ deliveryAddress: 'Warehouse' }],
      stops: [{ sequence: 1, jobId: 'job-1', status: 'ARRIVED' }],
    });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/routes/route-1`,
      { headers: { 'x-trovan-support-capability': token } },
    );
    apiFetch.mockResolvedValueOnce(response({ route: { id: 'other-route' }, jobs: [], stops: [],
      stopLimit: 200, stopsTruncated: false,
      limit: 100, truncated: false, supportSession: supportMeta() }));
    await expect(support.readRouteDetail('route-1')).rejects.toThrow('did not match');
    await expect(support.readRoutes()).rejects.toThrow('no longer active');
  });

  it.each([
    ['foreign job', { sequence: 1, jobId: 'foreign-job', status: 'PENDING', proofRequired: false,
      plannedArrival: null, actualArrival: null, actualDeparture: null }],
    ['unknown status', { sequence: 1, jobId: 'job-1', status: 'UNKNOWN', proofRequired: false,
      plannedArrival: null, actualArrival: null, actualDeparture: null }],
    ['private note', { sequence: 1, jobId: 'job-1', status: 'PENDING', proofRequired: false,
      plannedArrival: null, actualArrival: null, actualDeparture: null, notes: 'Private driver note' }],
  ])('rejects a route stop with %s before exposing support detail', async (_label, stop) => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate route status ticket');
    apiFetch.mockResolvedValueOnce(response({ route: { id: 'route-1' },
      jobs: [{ id: 'job-1', pickupAddress: 'Depot', deliveryAddress: 'Warehouse' }],
      stops: [stop], stopLimit: 200, stopsTruncated: false,
      limit: 100, truncated: false, supportSession: supportMeta() }));
    await expect(support.readRouteDetail('route-1')).rejects.toThrow('did not match');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('sends a name correction only to the active target and rejects mismatched write readback', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ customer: { id: 'customer-1', name: 'Corrected' },
      supportSession: supportMeta() }));
    await expect(support.renameCustomer('customer-1', 'Original', 'Corrected')).resolves.toMatchObject({
      id: 'customer-1', name: 'Corrected',
    });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers/customer-1/name`,
      { method: 'PATCH', headers: { 'x-trovan-support-capability': token },
        body: JSON.stringify({ expectedName: 'Original', name: 'Corrected' }) },
    );
    apiFetch.mockResolvedValueOnce(response({ customer: { id: 'another-customer', name: 'Wrong' },
      supportSession: supportMeta() }));
    await expect(support.renameCustomer('customer-1', 'Corrected', 'Next')).rejects.toThrow('did not match');
  });

  it('reads one target contact and verifies an exact contact correction without exposing the capability', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ customer: { id: 'customer-1', name: 'Customer',
      email: 'before@example.test', phone: '555-0101', updatedAt: new Date().toISOString() },
    supportSession: supportMeta() }));
    const contact = await support.readCustomerContact('customer-1');
    expect(contact).toMatchObject({ id: 'customer-1', email: 'before@example.test' });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers/customer-1/contact`,
      { headers: { 'x-trovan-support-capability': token } },
    );
    apiFetch.mockResolvedValueOnce(response({ customer: { ...contact,
      email: 'after@example.test', phone: null }, supportSession: supportMeta() }));
    const changed = await support.correctCustomerContact('customer-1',
      { email: contact.email, phone: contact.phone }, { email: 'after@example.test', phone: null });
    expect(changed).toMatchObject({ id: 'customer-1', email: 'after@example.test', phone: null });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/customers/customer-1/contact`,
      { method: 'PATCH', headers: { 'x-trovan-support-capability': token },
        body: JSON.stringify({ expectedEmail: 'before@example.test', expectedPhone: '555-0101',
          email: 'after@example.test', phone: null }) },
    );
    expect(JSON.stringify(support)).not.toContain(token);
    apiFetch.mockResolvedValueOnce(response({ customer: { ...contact,
      email: 'unconfirmed@example.test' }, supportSession: supportMeta() }));
    await expect(support.correctCustomerContact('customer-1',
      { email: 'after@example.test', phone: null }, { email: 'next@example.test', phone: null }))
      .rejects.toThrow('did not match');
    await expect(support.readCustomerContact('customer-1')).rejects.toThrow('no longer active');
  });

  it('rejects another customer contact readback without displaying it', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ customer: { id: 'wrong-customer', name: 'Other',
      email: 'other@example.test', phone: null }, supportSession: supportMeta() }));
    await expect(support.readCustomerContact('customer-1')).rejects.toThrow('did not match');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });

  it('checks an unstarted job correction revision and keeps the capability target-bound', async () => {
    apiFetch.mockResolvedValueOnce(response(started()));
    const support = await startStaffSupportSession(organizationId, 'Investigate ticket 5432');
    apiFetch.mockResolvedValueOnce(response({ job: { id: 'job-1', customerName: 'Corrected label',
      status: 'pending', revision: 4, updatedAt: new Date().toISOString() },
    supportSession: supportMeta() }));
    await expect(support.renameJobCustomer('job-1', 3, 'Original label', ' Corrected label '))
      .resolves.toMatchObject({ id: 'job-1', customerName: 'Corrected label', revision: 4 });
    expect(apiFetch).toHaveBeenLastCalledWith(
      `/api/staff/support-sessions/${sessionId}/organizations/${organizationId}/jobs/job-1/customer-name`,
      { method: 'PATCH', headers: { 'x-trovan-support-capability': token },
        body: JSON.stringify({ expectedRevision: 3, expectedCustomerName: 'Original label',
          customerName: 'Corrected label' }) },
    );
    apiFetch.mockResolvedValueOnce(response({ job: { id: 'job-1', customerName: 'Next label',
      status: 'pending', revision: 4, updatedAt: new Date().toISOString() },
    supportSession: supportMeta() }));
    await expect(support.renameJobCustomer('job-1', 4, 'Corrected label', 'Next label'))
      .rejects.toThrow('did not match');
    await expect(support.readJobs()).rejects.toThrow('no longer active');
  });
});
