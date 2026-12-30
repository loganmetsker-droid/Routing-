import { unwrapApiData } from '@shared/contracts';
import { ApiError, apiFetchResponse } from './apiClient';
import { restoreStaffList } from './staffListResponse';

type SupportSessionStart = {
  id: string;
  targetOrganizationId: string;
  expiresAt: string;
  workspaceAccessEnabled: boolean;
  capabilityToken: string;
};

type SupportReadMeta = { supportSession: { id: string; expiresAt: string } };
type SupportRevocation = { id?: string; targetOrganizationId?: string; revokedAt?: string | null };

export type SupportProfile = SupportReadMeta & {
  organization: { id: string; name: string; slug: string; serviceTimezone: string | null };
};

export type SupportJobs = SupportReadMeta & {
  jobs: Array<{
    id: string; customerName: string; status: string; priority: string;
    timeWindowStart: string | null; timeWindowEnd: string | null;
    assignedRouteId: string | null; revision: number; updatedAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportJob = SupportJobs['jobs'][number];

export type SupportCustomers = SupportReadMeta & {
  customers: Array<{ id: string; name: string; updatedAt: string }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportCustomer = SupportCustomers['customers'][number];

export type SupportContact = {
  id: string; name: string; email: string | null; phone: string | null; updatedAt: string;
};

export type SupportRoutes = SupportReadMeta & {
  routes: Array<{
    id: string; status: string; workflowStatus: string;
    vehicleId: string | null; driverId: string | null; jobCount: number;
    plannedStart: string | null; actualStart: string | null; updatedAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportExceptions = SupportReadMeta & {
  exceptions: Array<{
    id: string; routeId: string | null;
    code: 'STOP_FAILED' | 'STOP_RESCHEDULED' | 'COMPLETION_LOCATION_VARIANCE' | 'OTHER';
    status: 'OPEN' | 'ACKNOWLEDGED'; revision: number; createdAt: string; updatedAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportDrivers = SupportReadMeta & {
  drivers: Array<{
    id: string; firstName: string; lastName: string; employmentStatus: string;
    status: string; currentVehicleId: string | null; updatedAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportVehicles = SupportReadMeta & {
  vehicles: Array<{
    id: string; make: string; model: string; year: number;
    vehicleType: string; status: string; updatedAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportRouteDetail = SupportReadMeta & {
  route: SupportRoutes['routes'][number] & { dispatchedAt: string | null; completedAt: string | null };
  jobs: Array<Pick<SupportJob, 'id' | 'customerName' | 'status' | 'priority' |
    'timeWindowStart' | 'timeWindowEnd' | 'assignedRouteId' | 'updatedAt'> & {
      pickupAddress: string; deliveryAddress: string;
    }>;
  stops: Array<{
    sequence: number; jobId: string;
    status: 'PENDING' | 'DISPATCHED' | 'ARRIVED' | 'SERVICED' | 'FAILED' | 'RESCHEDULED' | 'SKIPPED';
    plannedArrival: string | null; actualArrival: string | null; actualDeparture: string | null;
    proofRequired: boolean;
  }>;
  stopLimit: number;
  stopsTruncated: boolean;
  limit: number;
  truncated: boolean;
};

export type SupportActivity = SupportReadMeta & {
  activity: Array<{
    id: string; actorId: string; action: string; entityType: string;
    entityId: string; createdAt: string;
  }>;
  limit: number;
  nextCursor: string | null;
};

export type SupportDriverAssignment = Pick<SupportRoutes['routes'][number],
  'id' | 'driverId' | 'vehicleId' | 'status' | 'workflowStatus' | 'updatedAt'>;

export type StaffSupportHandle = {
  readonly id: string;
  readonly organizationId: string;
  readonly expiresAt: string;
  isActive: () => boolean;
  checkAvailability: () => Promise<void>;
  readProfile: () => Promise<SupportProfile>;
  readActivity: (after?: string) => Promise<SupportActivity>;
  readJobs: (after?: string) => Promise<SupportJobs>;
  readCustomers: (after?: string) => Promise<SupportCustomers>;
  readCustomerContact: (customerId: string) => Promise<SupportContact>;
  readRoutes: (after?: string) => Promise<SupportRoutes>;
  readExceptions: (after?: string) => Promise<SupportExceptions>;
  acknowledgeException: (exceptionId: string, expectedRevision: number) => Promise<SupportExceptions['exceptions'][number]>;
  readDrivers: (after?: string) => Promise<SupportDrivers>;
  readVehicles: (after?: string) => Promise<SupportVehicles>;
  readRouteDetail: (routeId: string) => Promise<SupportRouteDetail>;
  assignInitialRouteDriver: (routeId: string, expectedUpdatedAt: string,
    driverId: string) => Promise<SupportDriverAssignment>;
  renameCustomer: (customerId: string, expectedName: string, name: string) => Promise<SupportCustomer>;
  correctCustomerContact: (customerId: string, expected: Pick<SupportContact, 'email' | 'phone'>,
    proposed: Pick<SupportContact, 'email' | 'phone'>) => Promise<SupportContact>;
  renameJobCustomer: (jobId: string, expectedRevision: number, expectedCustomerName: string,
    customerName: string) => Promise<Pick<SupportJob, 'id' | 'customerName' | 'status' | 'revision' | 'updatedAt'>>;
  end: () => Promise<void>;
};

async function read<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetchResponse(path, init);
  return unwrapApiData<T>(await response.json());
}

const capabilityPattern = /^[A-Za-z0-9_-]{43}$/;
const activityActions = new Set([
  'support_session.start', 'support_session.read_organization_profile',
  'support_session.read_recent_jobs', 'support_session.read_recent_customers',
  'support_session.read_customer_contact', 'support_session.read_recent_routes',
  'support_session.read_unresolved_exceptions', 'support_session.read_recent_drivers',
  'support_session.read_recent_vehicles', 'support_session.read_route_detail',
  'support_customer.correct_contact', 'support_customer.rename',
  'support_job.correct_customer_name', 'support_route.assign_initial_driver',
  'support_exception.acknowledge',
]);
const listCursorPattern = /^[A-Za-z0-9_-]{1,200}$/;
const listPath = (kind: string, after?: string) => {
  if (after === undefined) return kind;
  if (!listCursorPattern.test(after)) throw new Error('Invalid support list cursor. Refresh this list.');
  return `${kind}?after=${encodeURIComponent(after)}`;
};
const validListCursor = (value: unknown) => value == null ||
  (typeof value === 'string' && listCursorPattern.test(value));
const supportStopStatuses = new Set([
  'PENDING', 'DISPATCHED', 'ARRIVED', 'SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED',
]);
const validOptionalIsoTime = (value: unknown) => value === null ||
  (typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value);
const validContact = (value: unknown, maximum: number): value is string | null =>
  value === null || (typeof value === 'string' && value.length > 0 && value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value));
const onlyKeys = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

export async function startStaffSupportSession(
  organizationId: string, reason: string, ticketReference?: string,
): Promise<StaffSupportHandle> {
  const documentedReason = reason.trim();
  const ticket = ticketReference?.trim();
  if (documentedReason.length < 10 || documentedReason.length > 500 || (ticket && ticket.length > 128)) {
    throw new Error('A support reason of 10–500 characters and a ticket of at most 128 characters are required.');
  }
  const started = await read<SupportSessionStart>('/api/staff/support-sessions', {
    method: 'POST',
    body: JSON.stringify({ organizationId, reason: documentedReason, ...(ticket ? { ticketReference: ticket } : {}) }),
  });
  if (!started || started.targetOrganizationId !== organizationId || started.workspaceAccessEnabled !== false ||
    !started.id || !capabilityPattern.test(started.capabilityToken || '') ||
    !Number.isFinite(Date.parse(started.expiresAt)) || Date.parse(started.expiresAt) <= Date.now()) {
    throw new Error('Support session did not match the requested organization or supported access scope.');
  }
  const { id, expiresAt, capabilityToken } = started;

  // The one-time bearer secret exists only in this closure. Never put it in
  // React state, local/session storage, a URL, or the returned handle.
  let capability: string | null = capabilityToken;
  let closing: Promise<void> | null = null;
  const basePath = `/api/staff/support-sessions/${encodeURIComponent(id)}`;
  const targetPath = `${basePath}/organizations/${encodeURIComponent(organizationId)}`;
  let effectiveExpiry = expiresAt;
  const isActive = () => capability !== null && Date.parse(effectiveExpiry) > Date.now();
  const confirmsRevocation = (record: SupportRevocation | null, requireTarget: boolean) =>
    record?.id === id && (record.targetOrganizationId === organizationId ||
      (!requireTarget && record.targetOrganizationId === undefined)) &&
    typeof record.revokedAt === 'string' && validOptionalIsoTime(record.revokedAt);
  const revokeAndConfirm = async () => {
    try {
      // A pagehide can otherwise cancel the close during CORS preflight.
      // Only this bodyless revocation may finish after navigation.
      const revoked = await read<SupportRevocation>(basePath, {
        method: 'DELETE', keepalive: true, redirect: 'error',
      });
      if (!confirmsRevocation(revoked, false)) {
        throw new Error('Support session revocation could not be confirmed.');
      }
    } catch (error) {
      // An explicit rejection is not ambiguous. An interrupted or malformed
      // reply can follow a committed close, so read this session once, not retry DELETE.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      try {
        const confirmation = await read<SupportRevocation>(basePath, {
          method: 'GET', cache: 'no-store', redirect: 'error',
        });
        if (confirmsRevocation(confirmation, true)) return;
      } catch { /* No verified closure: preserve the original error. */ }
      throw error;
    }
  };
  const requestWithCapability = async <T extends SupportReadMeta>(path: string, init?: RequestInit): Promise<T> => {
    if (!isActive()) {
      capability = null;
      throw new Error('Support session is no longer active. Start a new documented session.');
    }
    try {
      const result = await read<T>(path, {
        ...init, headers: { ...init?.headers, 'x-trovan-support-capability': capability! },
      });
      if (!isActive()) {
        capability = null;
        throw new Error('Support session is no longer active. Start a new documented session.');
      }
      if (result?.supportSession?.id !== id || !Number.isFinite(Date.parse(result.supportSession.expiresAt)) ||
        Date.parse(result.supportSession.expiresAt) <= Date.now() ||
        Date.parse(result.supportSession.expiresAt) > Date.parse(expiresAt)) {
        capability = null;
        throw new Error('Support readback did not match the active session.');
      }
      // Concurrent reads can arrive out of order. A previous, longer deadline
      // must never restore time removed by a scoped read or availability check.
      if (Date.parse(result.supportSession.expiresAt) < Date.parse(effectiveExpiry)) {
        effectiveExpiry = result.supportSession.expiresAt;
      }
      return result;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) capability = null;
      throw error;
    }
  };
  const scopedRequest = <T extends SupportReadMeta>(suffix: string, init?: RequestInit) =>
    requestWithCapability<T>(`${targetPath}/${suffix}`, init);
  const scopedRead = <T extends SupportReadMeta>(suffix: string) => scopedRequest<T>(suffix);
  const scopedList = async <T extends SupportReadMeta>(suffix: string, name: keyof T & string) => {
    const data = await scopedRead<SupportReadMeta>(suffix);
    try {
      return restoreStaffList<T>(data, name);
    } catch {
      capability = null;
      throw new Error('Support list readback did not match the bounded response.');
    }
  };

  return {
    id,
    organizationId,
    get expiresAt() { return effectiveExpiry; },
    isActive,
    async checkAvailability() {
      try {
        await requestWithCapability<SupportReadMeta>(`${basePath}?availabilityFor=${encodeURIComponent(organizationId)}`);
      } catch (error) {
        capability = null;
        throw error;
      }
    },
    async readProfile() {
      const profile = await scopedRead<SupportProfile>('profile');
      if (profile.organization?.id !== organizationId) {
        capability = null;
        throw new Error('Support profile did not match the requested organization.');
      }
      return profile;
    },
    async readActivity(after) {
      const result = await scopedList<SupportActivity>(listPath('activity', after), 'activity');
      if (!Array.isArray(result.activity) || result.activity.length > 50 || result.limit !== 50 ||
        !validListCursor(result.nextCursor) || (after && result.nextCursor === after) ||
        result.activity.some((entry) => !entry || !onlyKeys(entry, [
          'id', 'actorId', 'action', 'entityType', 'entityId', 'createdAt',
        ]) || typeof entry.id !== 'string' || !entry.id ||
          typeof entry.actorId !== 'string' || !entry.actorId ||
          !activityActions.has(entry.action) ||
          typeof entry.entityType !== 'string' || !entry.entityType ||
          typeof entry.entityId !== 'string' || !entry.entityId ||
          !Number.isFinite(Date.parse(entry.createdAt)))) {
        capability = null;
        throw new Error('Support activity readback did not match the bounded response.');
      }
      return result;
    },
    async readJobs(after) {
      const jobs = await scopedList<SupportJobs>(listPath('jobs', after), 'jobs');
      if (!Array.isArray(jobs.jobs) || jobs.jobs.length > 50 || jobs.limit !== 50 ||
        !validListCursor(jobs.nextCursor) || (after && jobs.nextCursor === after)) {
        capability = null;
        throw new Error('Support jobs readback did not match the bounded response.');
      }
      return jobs;
    },
    async readCustomers(after) {
      const customers = await scopedList<SupportCustomers>(listPath('customers', after), 'customers');
      if (!Array.isArray(customers.customers) || customers.customers.length > 50 || customers.limit !== 50 ||
        !validListCursor(customers.nextCursor) || (after && customers.nextCursor === after)) {
        capability = null;
        throw new Error('Support customers readback did not match the bounded response.');
      }
      return customers;
    },
    async readCustomerContact(customerId) {
      if (!customerId) throw new Error('A customer is required for contact review.');
      const result = await scopedRead<SupportReadMeta & { customer: SupportContact }>(
        `customers/${encodeURIComponent(customerId)}/contact`);
      if (result?.customer?.id !== customerId ||
        !validContact(result.customer.email, 100) || !validContact(result.customer.phone, 20)) {
        capability = null;
        throw new Error('Support contact readback did not match the requested customer.');
      }
      return result.customer;
    },
    async readRoutes(after) {
      const routes = await scopedList<SupportRoutes>(listPath('routes', after), 'routes');
      if (!Array.isArray(routes.routes) || routes.routes.length > 50 || routes.limit !== 50 ||
        !validListCursor(routes.nextCursor) || (after && routes.nextCursor === after) ||
        routes.routes.some((route) => !route || typeof route.id !== 'string' ||
          !Number.isSafeInteger(route.jobCount) || route.jobCount < 0)) {
        capability = null;
        throw new Error('Support routes readback did not match the bounded response.');
      }
      return routes;
    },
    async readExceptions(after) {
      const exceptions = await scopedList<SupportExceptions>(listPath('exceptions', after), 'exceptions');
      if (!Array.isArray(exceptions.exceptions) || exceptions.exceptions.length > 50 ||
        exceptions.limit !== 50 || !validListCursor(exceptions.nextCursor) ||
        (after && exceptions.nextCursor === after) || exceptions.exceptions.some((item) =>
          !item || !onlyKeys(item, ['id', 'routeId', 'code', 'status', 'revision', 'createdAt', 'updatedAt']) ||
          typeof item.id !== 'string' || !item.id ||
          (item.routeId !== null && (typeof item.routeId !== 'string' || !item.routeId)) ||
          !['STOP_FAILED', 'STOP_RESCHEDULED', 'COMPLETION_LOCATION_VARIANCE', 'OTHER'].includes(item.code) ||
          !['OPEN', 'ACKNOWLEDGED'].includes(item.status) ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 ||
          !Number.isFinite(Date.parse(item.createdAt)) || !Number.isFinite(Date.parse(item.updatedAt)))) {
        capability = null;
        throw new Error('Support exceptions readback did not match the bounded response.');
      }
      return exceptions;
    },
    async acknowledgeException(exceptionId, expectedRevision) {
      if (!exceptionId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('An exception and its current revision are required.');
      }
      const result = await scopedRequest<SupportReadMeta & { exception: SupportExceptions['exceptions'][number] }>(
        `exceptions/${encodeURIComponent(exceptionId)}/acknowledge`,
        { method: 'PATCH', body: JSON.stringify({ expectedRevision }) },
      );
      const item = result?.exception;
      if (!item || !onlyKeys(item, ['id', 'routeId', 'code', 'status', 'revision', 'createdAt', 'updatedAt']) ||
        item.id !== exceptionId || !item.routeId || item.status !== 'ACKNOWLEDGED' ||
        item.revision !== expectedRevision + 1 ||
        !['STOP_FAILED', 'STOP_RESCHEDULED', 'COMPLETION_LOCATION_VARIANCE', 'OTHER'].includes(item.code) ||
        !Number.isFinite(Date.parse(item.createdAt)) || !Number.isFinite(Date.parse(item.updatedAt))) {
        capability = null;
        throw new Error('Support exception acknowledgement did not match the requested record.');
      }
      return item;
    },
    async readDrivers(after) {
      const drivers = await scopedList<SupportDrivers>(listPath('drivers', after), 'drivers');
      if (!Array.isArray(drivers.drivers) || drivers.drivers.length > 50 || drivers.limit !== 50 ||
        !validListCursor(drivers.nextCursor) || (after && drivers.nextCursor === after) ||
        drivers.drivers.some((driver) => !driver || !onlyKeys(driver, [
          'id', 'firstName', 'lastName', 'employmentStatus', 'status', 'currentVehicleId', 'updatedAt',
        ]) || typeof driver.id !== 'string' || typeof driver.firstName !== 'string' ||
          typeof driver.lastName !== 'string' || typeof driver.status !== 'string' ||
          typeof driver.employmentStatus !== 'string' ||
          (driver.currentVehicleId !== null && typeof driver.currentVehicleId !== 'string') ||
          !Number.isFinite(Date.parse(driver.updatedAt)))) {
        capability = null;
        throw new Error('Support drivers readback did not match the bounded response.');
      }
      return drivers;
    },
    async readVehicles(after) {
      const vehicles = await scopedList<SupportVehicles>(listPath('vehicles', after), 'vehicles');
      if (!Array.isArray(vehicles.vehicles) || vehicles.vehicles.length > 50 || vehicles.limit !== 50 ||
        !validListCursor(vehicles.nextCursor) || (after && vehicles.nextCursor === after) ||
        vehicles.vehicles.some((vehicle) => !vehicle || !onlyKeys(vehicle, [
          'id', 'make', 'model', 'year', 'vehicleType', 'status', 'updatedAt',
        ]) || typeof vehicle.id !== 'string' || typeof vehicle.make !== 'string' ||
          typeof vehicle.model !== 'string' || !Number.isSafeInteger(vehicle.year) ||
          typeof vehicle.vehicleType !== 'string' || typeof vehicle.status !== 'string' ||
          !Number.isFinite(Date.parse(vehicle.updatedAt)))) {
        capability = null;
        throw new Error('Support vehicles readback did not match the bounded response.');
      }
      return vehicles;
    },
    async readRouteDetail(routeId) {
      if (!routeId) throw new Error('A route is required for support review.');
      const detail = await scopedList<SupportRouteDetail>(`routes/${encodeURIComponent(routeId)}`, 'jobs');
      if (detail?.route?.id !== routeId || !Array.isArray(detail.jobs) ||
        detail.limit !== 100 || detail.jobs.length > 100 || typeof detail.truncated !== 'boolean' ||
        detail.jobs.some((job) => !job || typeof job.id !== 'string' ||
          typeof job.pickupAddress !== 'string' || typeof job.deliveryAddress !== 'string') ||
        !Array.isArray(detail.stops) || detail.stopLimit !== 200 || detail.stops.length > 200 ||
        typeof detail.stopsTruncated !== 'boolean' ||
        detail.stops.some((stop, index) => !stop || !onlyKeys(stop, [
          'sequence', 'jobId', 'status', 'plannedArrival', 'actualArrival',
          'actualDeparture', 'proofRequired',
        ]) || !Number.isSafeInteger(stop.sequence) || stop.sequence < 1 ||
          (index > 0 && stop.sequence <= (detail.stops[index - 1]?.sequence ?? Infinity)) ||
          !detail.jobs.some((job) => job.id === stop.jobId) ||
          !supportStopStatuses.has(stop.status) || typeof stop.proofRequired !== 'boolean' ||
          !validOptionalIsoTime(stop.plannedArrival) || !validOptionalIsoTime(stop.actualArrival) ||
          !validOptionalIsoTime(stop.actualDeparture))) {
        capability = null;
        throw new Error('Support route detail did not match the selected route.');
      }
      return detail;
    },
    async assignInitialRouteDriver(routeId, expectedUpdatedAt, driverId) {
      if (!routeId || !driverId || !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
        new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt) {
        throw new Error('A route, driver and current route update time are required.');
      }
      const result = await scopedRequest<SupportReadMeta & { route: SupportDriverAssignment }>(
        `routes/${encodeURIComponent(routeId)}/driver`,
        { method: 'PATCH', body: JSON.stringify({ driverId, expectedUpdatedAt }) },
      );
      const assigned = result?.route;
      if (!assigned || !onlyKeys(assigned, ['id', 'driverId', 'vehicleId', 'status',
        'workflowStatus', 'updatedAt']) || assigned.id !== routeId ||
        assigned.driverId !== driverId || typeof assigned.vehicleId !== 'string' ||
        !assigned.vehicleId ||
        assigned.status !== 'assigned' || assigned.workflowStatus !== 'ready_for_dispatch' ||
        typeof assigned.updatedAt !== 'string' ||
        !Number.isFinite(Date.parse(assigned.updatedAt))) {
        capability = null;
        throw new Error('Support assignment did not match the requested route and driver.');
      }
      return assigned;
    },
    async renameCustomer(customerId, expectedName, name) {
      const proposed = name.trim();
      if (!customerId || !expectedName || expectedName.length > 200 || !proposed ||
        proposed.length > 200 || /[\u0000-\u001f\u007f]/.test(proposed)) {
        throw new Error('A valid customer name correction is required.');
      }
      const result = await scopedRequest<SupportReadMeta & { customer: SupportCustomer }>(
        `customers/${encodeURIComponent(customerId)}/name`,
        { method: 'PATCH', body: JSON.stringify({ expectedName, name: proposed }) },
      );
      if (result?.customer?.id !== customerId || result.customer.name !== proposed) {
        capability = null;
        throw new Error('Support customer correction did not match the requested record.');
      }
      return result.customer;
    },
    async correctCustomerContact(customerId, expected, proposed) {
      if (!customerId || !expected || !proposed ||
        !validContact(expected.email, 100) || !validContact(expected.phone, 20) ||
        !validContact(proposed.email, 100) || !validContact(proposed.phone, 20) ||
        (expected.email === proposed.email && expected.phone === proposed.phone)) {
        throw new Error('A valid, changed customer contact is required.');
      }
      const result = await scopedRequest<SupportReadMeta & { customer: SupportContact }>(
        `customers/${encodeURIComponent(customerId)}/contact`,
        { method: 'PATCH', body: JSON.stringify({ expectedEmail: expected.email,
          expectedPhone: expected.phone, email: proposed.email, phone: proposed.phone }) },
      );
      if (result?.customer?.id !== customerId || result.customer.email !== proposed.email ||
        result.customer.phone !== proposed.phone) {
        capability = null;
        throw new Error('Support contact correction did not match the requested record.');
      }
      return result.customer;
    },
    async renameJobCustomer(jobId, expectedRevision, expectedCustomerName, customerName) {
      const proposed = customerName.trim();
      if (!jobId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
        !expectedCustomerName || expectedCustomerName.length > 200 || !proposed ||
        proposed.length > 200 || /[\u0000-\u001f\u007f]/.test(proposed)) {
        throw new Error('A valid unstarted job label correction is required.');
      }
      const result = await scopedRequest<SupportReadMeta & { job: Pick<SupportJob,
        'id' | 'customerName' | 'status' | 'revision' | 'updatedAt'> }>(
        `jobs/${encodeURIComponent(jobId)}/customer-name`,
        { method: 'PATCH', body: JSON.stringify({ expectedRevision, expectedCustomerName,
          customerName: proposed }) },
      );
      if (result?.job?.id !== jobId || result.job.customerName !== proposed ||
        result.job.revision !== expectedRevision + 1) {
        capability = null;
        throw new Error('Support job correction did not match the requested record and revision.');
      }
      return result.job;
    },
    end() {
      if (closing) return closing;
      capability = null;
      closing = revokeAndConfirm();
      return closing;
    },
  };
}
