import { unwrapApiData } from '@shared/contracts';
import { apiFetchResponse } from './apiClient';
import { restoreStaffList } from './staffListResponse';

export type StaffRevenueOverview = {
  asOf: string;
  currency: 'USD';
  source: 'approved_signed_order_terms';
  contractedMrrCents: number;
  contractedArrCents: number;
  contractedCustomers: number;
  newContractedCustomers30d: number;
  collectedRecurring: { state: 'unavailable'; reason: string } | {
    state: 'available'; source: 'verified_stripe_invoice_payments'; amountCents: number;
    windowStart: string; windowEnd: string; mode: 'live' | 'test';
  };
  approvedEvaluations: { state: 'unavailable'; reason: string } |
    { state: 'available'; activeCount: number; newApproved30d: number };
};

export type StaffOrganizationEvaluation = {
  organizationId: string;
  asOf: string;
  state: 'none' | 'scheduled' | 'active' | 'expired' | 'ended';
  latest: null | {
    id: string;
    kind: 'approved' | 'ended';
    effectiveAt: string;
    scheduledEndAt: string | null;
    approvalReference: string;
    reason: string;
    recordedAt: string;
  };
};

export type StaffEvaluationInput = {
  kind: 'approved' | 'ended';
  effectiveAt: string;
  scheduledEndAt: string | null;
  approvalReference: string;
  reason: string;
  expectedPreviousEventId: string | null;
};

export type StaffRecordedEvaluation = {
  id: string;
  organizationId: string;
  kind: StaffEvaluationInput['kind'];
  effectiveAt: string;
  scheduledEndAt: string | null;
};

const validTime = (value: unknown): value is string =>
  typeof value === 'string' && /(Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

export type StaffInvoiceFact =
  | { state: 'not_found' | 'unverified' }
  | { state: 'verified'; invoiceId: string; amountCents: number; invoiceDate: string };

export type StaffInvoiceStatus =
  | { state: 'unavailable'; reason: string }
  | { state: 'available'; checkedAt: string; paidWindowDays: number; mode: 'live' | 'test';
      companies: { organizationId: string; organizationName: string; paid: StaffInvoiceFact; pastDue: StaffInvoiceFact }[];
      paidCompanies: number; pastDueCompanies: number; unverifiedCompanies: number };

export async function getStaffInvoiceStatus(): Promise<StaffInvoiceStatus> {
  const response = await apiFetchResponse('/api/staff/revenue/overview?invoiceEvidence=true');
  const payload = unwrapApiData<StaffInvoiceStatus>(await response.json());
  if (payload?.state === 'unavailable' && typeof payload.reason === 'string' && payload.reason.trim()) return payload;
  const invalid = new Error('Invoice evidence was incomplete or inconsistent. No counts were shown.');
  if (payload?.state !== 'available') throw invalid;
  let result: Extract<StaffInvoiceStatus, { state: 'available' }>;
  try {
    result = restoreStaffList(payload, 'companies');
  } catch {
    throw invalid;
  }
  const validFact = (fact?: StaffInvoiceFact) =>
    fact?.state === 'not_found' || fact?.state === 'unverified' ||
    (fact?.state === 'verified' && /^in_[A-Za-z0-9_]{1,128}$/.test(fact.invoiceId) &&
      typeof fact.invoiceId === 'string' && Number.isSafeInteger(fact.amountCents) &&
      fact.amountCents > 0 && validTime(fact.invoiceDate));
  if (!validTime(result.checkedAt) ||
    result.paidWindowDays !== 45 || !['live', 'test'].includes(result.mode) ||
    !Array.isArray(result.companies) || result.companies.length > 10 ||
    !result.companies.every((row) => row && typeof row.organizationId === 'string' && row.organizationId.trim() &&
      typeof row.organizationName === 'string' && row.organizationName.trim() &&
      validFact(row.paid) && validFact(row.pastDue) &&
      !(row.paid.state === 'verified' && row.pastDue.state === 'verified' && row.paid.invoiceId === row.pastDue.invoiceId)) ||
    new Set(result.companies.map((row) => row.organizationId)).size !== result.companies.length ||
    result.paidCompanies !== result.companies.filter((row) => row.paid.state === 'verified').length ||
    result.pastDueCompanies !== result.companies.filter((row) => row.pastDue.state === 'verified').length ||
    result.unverifiedCompanies !== result.companies.filter((row) =>
      row.paid.state === 'unverified' || row.pastDue.state === 'unverified').length) {
    throw invalid;
  }
  return result;
}

export async function getStaffOrganizationEvaluation(organizationId: string): Promise<StaffOrganizationEvaluation> {
  const response = await apiFetchResponse(`/api/staff/revenue/organizations/${encodeURIComponent(organizationId)}/evaluations/latest`);
  const result = unwrapApiData<StaffOrganizationEvaluation>(await response.json());
  const event = result?.latest;
  if (!result || result.organizationId !== organizationId || !validTime(result.asOf) ||
    !['none', 'scheduled', 'active', 'expired', 'ended'].includes(result.state) ||
    !(event === null || (event && typeof event.id === 'string' && event.id.length > 0 &&
      ['approved', 'ended'].includes(event.kind) && validTime(event.effectiveAt) &&
      validTime(event.recordedAt) && (event.scheduledEndAt === null || validTime(event.scheduledEndAt)) &&
      typeof event.approvalReference === 'string' && typeof event.reason === 'string')) ||
    (event === null && result.state !== 'none')) {
    throw new Error('Evaluation readback was incomplete or targeted a different organization.');
  }
  return result;
}

export async function recordStaffEvaluation(organizationId: string,
  input: StaffEvaluationInput): Promise<StaffRecordedEvaluation> {
  const response = await apiFetchResponse(`/api/staff/revenue/organizations/${encodeURIComponent(organizationId)}/evaluations`,
    { method: 'POST', body: JSON.stringify(input) });
  const result = unwrapApiData<StaffRecordedEvaluation>(await response.json());
  if (!result || result.organizationId !== organizationId || typeof result.id !== 'string' ||
    !result.id || result.kind !== input.kind || !validTime(result.effectiveAt) ||
    (result.scheduledEndAt !== null && !validTime(result.scheduledEndAt))) {
    throw new Error('Evaluation write result was incomplete or targeted a different organization.');
  }
  return result;
}

export async function getStaffRevenueOverview(): Promise<StaffRevenueOverview> {
  const response = await apiFetchResponse('/api/staff/revenue/overview');
  const result = unwrapApiData<StaffRevenueOverview>(await response.json());
  if (!result || result.currency !== 'USD' || result.source !== 'approved_signed_order_terms' ||
    !Number.isFinite(Date.parse(result.asOf)) ||
    !Number.isSafeInteger(result.contractedMrrCents) || result.contractedMrrCents < 0 ||
    !Number.isSafeInteger(result.contractedArrCents) ||
    result.contractedArrCents !== result.contractedMrrCents * 12 ||
    !Number.isSafeInteger(result.contractedCustomers) || result.contractedCustomers < 0 ||
    !Number.isSafeInteger(result.newContractedCustomers30d) || result.newContractedCustomers30d < 0 ||
    !(result.collectedRecurring?.state === 'unavailable' &&
      typeof result.collectedRecurring.reason === 'string' && result.collectedRecurring.reason.length > 0 ||
      result.collectedRecurring?.state === 'available' &&
      result.collectedRecurring.source === 'verified_stripe_invoice_payments' &&
      ['live', 'test'].includes(result.collectedRecurring.mode) &&
      Number.isSafeInteger(result.collectedRecurring.amountCents) &&
      validTime(result.collectedRecurring.windowStart) &&
      validTime(result.collectedRecurring.windowEnd) &&
      Date.parse(result.collectedRecurring.windowEnd) === Date.parse(result.asOf) &&
      Date.parse(result.collectedRecurring.windowEnd) - Date.parse(result.collectedRecurring.windowStart) ===
        30 * 86_400_000) ||
    !(result.approvedEvaluations?.state === 'unavailable' ||
      (result.approvedEvaluations?.state === 'available' &&
        Number.isSafeInteger(result.approvedEvaluations.activeCount) &&
        result.approvedEvaluations.activeCount >= 0 &&
        Number.isSafeInteger(result.approvedEvaluations.newApproved30d) &&
        result.approvedEvaluations.newApproved30d >= 0))) {
    throw new Error('Revenue readback was incomplete or inconsistent. No figures were shown.');
  }
  return result;
}
