import { unwrapApiData } from '@shared/contracts';
import { apiFetchResponse } from './apiClient';

const MAX_CENTS = 2_147_483_647;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const documentHash = /^[a-f0-9]{64}$/;
const explicitTime = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

type Terms = {
  kind: 'contract' | 'terminated';
  effectiveAt: string;
  monthlyBaseCents: number;
  recurringDiscountCents: number;
};

export type StaffPilotTerm = Terms & {
  id: string;
  documentReference: string;
  documentSha256: string;
};

export type StaffPilotTermInput = Omit<StaffPilotTerm, 'id'> & {
  expectedPreviousEventId: string | null;
};

export type StaffPilotTermsSnapshot = {
  organizationId: string;
  asOf: string;
  currency: 'USD';
  latest: StaffPilotTerm | null;
  effective: StaffPilotTerm | null;
};

export function parsePilotTermTime(value: string): number {
  const date = explicitTime.exec(value)?.[1];
  if (!date) return NaN;
  const calendarDay = new Date(date + 'T00:00:00Z');
  return Number.isFinite(calendarDay.getTime()) && calendarDay.toISOString().slice(0, 10) === date
    ? Date.parse(value) : NaN;
}

export function parsePilotTermUsd(value: string): number | null {
  const amount = /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!amount) return null;
  const cents = Number(amount[1]) * 100 + Number((amount[2] || '').padEnd(2, '0'));
  return cents <= MAX_CENTS ? cents : null;
}

export function validPilotTermReference(value: string): boolean {
  return value.length >= 3 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function validPilotTermHash(value: string): boolean {
  return documentHash.test(value);
}

function validTerms(value: Partial<Terms>): value is Terms {
  const { kind, effectiveAt, monthlyBaseCents: base, recurringDiscountCents: discount } = value;
  return typeof effectiveAt === 'string' && Number.isFinite(parsePilotTermTime(effectiveAt)) &&
    typeof base === 'number' && typeof discount === 'number' &&
    Number.isInteger(base) && Number.isInteger(discount) &&
    (kind === 'terminated' ? base === 0 && discount === 0
      : kind === 'contract' && base > 0 && base <= MAX_CENTS && discount >= 0 && discount < base);
}

function validEvent(event: StaffPilotTerm | null): event is StaffPilotTerm {
  return Boolean(event && typeof event.id === 'string' && uuid.test(event.id) &&
    typeof event.documentReference === 'string' && validPilotTermReference(event.documentReference) &&
    typeof event.documentSha256 === 'string' && validPilotTermHash(event.documentSha256) &&
    validTerms(event));
}

function sameTerms(a: Terms, b: Terms): boolean {
  return a.kind === b.kind && parsePilotTermTime(a.effectiveAt) === parsePilotTermTime(b.effectiveAt) &&
    a.monthlyBaseCents === b.monthlyBaseCents && a.recurringDiscountCents === b.recurringDiscountCents;
}

function sameEvidence(a: Omit<StaffPilotTerm, 'id'>, b: Omit<StaffPilotTerm, 'id'>): boolean {
  return sameTerms(a, b) && a.documentReference === b.documentReference && a.documentSha256 === b.documentSha256;
}

export function confirmsPilotTermReadback(snapshot: StaffPilotTermsSnapshot, eventId: string,
  input: StaffPilotTermInput): boolean {
  const event = snapshot.latest;
  return Boolean(event && event.id === eventId && sameEvidence(event, input));
}

const endpoint = (organizationId: string) =>
  `/api/staff/revenue/organizations/${encodeURIComponent(organizationId)}/pilot-terms`;

export async function getStaffPilotTerms(organizationId: string): Promise<StaffPilotTermsSnapshot> {
  const response = await apiFetchResponse(endpoint(organizationId) + '/latest', { cache: 'no-store' });
  const result = unwrapApiData<StaffPilotTermsSnapshot>(await response.json());
  const asOf = typeof result?.asOf === 'string' ? parsePilotTermTime(result.asOf) : NaN;
  const invalid = new Error('Signed terms readback was incomplete or did not match this organization.');
  if (!result || result.organizationId !== organizationId || result.currency !== 'USD' ||
      !Number.isFinite(asOf) || (result.latest !== null && !validEvent(result.latest)) ||
      (result.effective !== null && !validEvent(result.effective))) throw invalid;
  const { latest, effective } = result;
  if (latest === null) {
    if (effective !== null) throw invalid;
  } else if (parsePilotTermTime(latest.effectiveAt) <= asOf) {
    if (!effective || effective.id !== latest.id || !sameEvidence(effective, latest)) throw invalid;
  } else if (effective && (effective.id === latest.id || parsePilotTermTime(effective.effectiveAt) > asOf)) {
    throw invalid;
  }
  return result;
}

export async function recordStaffPilotTerm(organizationId: string, input: StaffPilotTermInput): Promise<string> {
  const response = await apiFetchResponse(endpoint(organizationId),
    { method: 'POST', body: JSON.stringify(input), cache: 'no-store' });
  const result = unwrapApiData<Terms & { id: string; organizationId: string }>(await response.json());
  if (!result || typeof result.id !== 'string' || !uuid.test(result.id) ||
      result.id === input.expectedPreviousEventId || result.organizationId !== organizationId ||
      !validTerms(result) || !sameTerms(result, input)) {
    throw new Error('The write response did not match the signed terms submitted.');
  }
  return result.id;
}
