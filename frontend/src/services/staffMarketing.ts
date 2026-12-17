import { unwrapApiData } from '@shared/contracts';
import { apiFetchResponse } from './apiClient';
import { restoreStaffList } from './staffListResponse';

export type StaffLeadStatus = 'new' | 'contacted' | 'qualified' | 'closed';

export type StaffLead = {
  id: string;
  name: string;
  workEmail: string;
  company: string;
  fleetSize: string;
  exactFleetSize?: number | null;
  requestType: string;
  notes?: string | null;
  source: string;
  pagePath?: string | null;
  status: StaffLeadStatus;
  notificationStatus: 'pending' | 'sent' | 'failed' | 'skipped';
  notificationMessageId?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type StaffBounce = {
  id: string;
  messageId: string;
  bounceType: string;
  bounceName: string;
  inactive: boolean;
  leadId?: string | null;
  providerBouncedAt?: string | null;
  createdAt: string;
};

async function read<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetchResponse(path, init);
  return unwrapApiData<T>(await response.json());
}

export const listStaffLeads = async () =>
  restoreStaffList<{ leads: StaffLead[] }>(await read<unknown>('/api/marketing-leads'), 'leads');

export const listStaffBounces = async () =>
  restoreStaffList<{ bounces: StaffBounce[] }>(await read<unknown>('/api/marketing-leads/postmark/bounces'), 'bounces');

export const updateStaffLeadStatus = (id: string, status: StaffLeadStatus) =>
  read<{ lead: StaffLead }>(`/api/marketing-leads/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });

export type WebsiteLeadReceipt = Pick<StaffLead, 'id' | 'company' | 'requestType' | 'status'
  | 'notificationStatus' | 'createdAt' | 'updatedAt'> & { source: 'website' };

export const getWebsiteLeadReceipt = (id: string) =>
  read<{ receipt: WebsiteLeadReceipt }>(`/api/marketing-leads/website/${encodeURIComponent(id)}`);

export const closeWebsiteLeadReceipt = (id: string, updatedAt: string) =>
  read<{ receipt: WebsiteLeadReceipt }>(`/api/marketing-leads/website/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify({ updatedAt }),
  });
