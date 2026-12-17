import { unwrapApiData } from '@shared/contracts';
import { apiFetchResponse } from './apiClient';
import { restoreStaffList } from './staffListResponse';

export type ServiceAccess = {
  status: 'active' | 'suspended';
  version: number;
  reason: string | null;
  changedAt: string | null;
  changedByUserId: string | null;
};

export type StaffBilling = {
  state: 'paid' | 'past_due' | 'unpaid' | 'unknown';
  source: string;
  checkedAt: string | null;
  invoiceId?: string | null;
  invoiceStatus?: string | null;
  subscriptionStatus?: string | null;
  invoiceCreatedAt?: string | null;
  amountPaid?: number | null;
  amountRemaining?: number | null;
  currency?: string | null;
};

export type StaffOrganization = {
  id: string;
  name: string;
  slug: string;
  serviceAccess: ServiceAccess;
  billing: StaffBilling;
};

export type StaffOrganizationPage = {
  organizations: StaffOrganization[];
  nextCursor: string | null;
};

async function read<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetchResponse(path, init);
  return unwrapApiData<T>(await response.json());
}

export const listStaffOrganizations = async (after?: string) =>
  restoreStaffList<StaffOrganizationPage>(
    await read<unknown>(`/api/staff/organizations${after ? `?after=${encodeURIComponent(after)}` : ''}`),
    'organizations',
  );

export const getStaffOrganization = (id: string) =>
  read<StaffOrganization>(`/api/staff/organizations/${encodeURIComponent(id)}`);

export const changeStaffServiceAccess = (
  id: string,
  status: ServiceAccess['status'],
  expectedVersion: number,
  reason: string,
) => read<{ status: ServiceAccess['status']; version: number }>(
  `/api/staff/organizations/${encodeURIComponent(id)}/service-access`,
  { method: 'PATCH', body: JSON.stringify({ status, expectedVersion, reason }) },
);

export function billingLabel(billing: StaffBilling): string {
  if (billing.source === 'not_refreshed') return 'Not refreshed';
  if (billing.state === 'paid') return 'Stripe payment verified';
  if (billing.state === 'past_due') return 'Past due invoice';
  if (billing.state === 'unpaid') return 'Open / unpaid invoice';
  if (billing.source === 'payment_unverified') return 'Payment unverified';
  return 'Unknown';
}
