import { beforeEach, expect, it, vi } from 'vitest';
import { confirmsPilotTermReadback, getStaffPilotTerms, parsePilotTermTime,
  parsePilotTermUsd, recordStaffPilotTerm, type StaffPilotTermInput } from './staffPilotTerms';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./apiClient', () => ({ apiFetchResponse: apiFetch }));

const id = 'a4d0c93b-538b-4784-bd91-460e57beb19f';
const org = '18d6184d-b43b-4d9d-8266-4e73766eb0b1';
const asOf = '2026-11-18T17:00:00Z';
const input: StaffPilotTermInput = { kind: 'contract', effectiveAt: '2026-11-18T10:00:00-06:00',
  documentReference: 'ORDER-QA-13', documentSha256: 'b'.repeat(64), monthlyBaseCents: 39_900,
  recurringDiscountCents: 1_001, expectedPreviousEventId: null };
const event = { id, ...input, effectiveAt: '2026-11-18T16:00:00Z' };
const data = (value: unknown) => ({ json: async () => ({ data: value }) });
beforeEach(() => apiFetch.mockReset());

it('parses exact USD cents and literal timezone-bearing source times', () => {
  expect(parsePilotTermUsd('399.09')).toBe(39_909);
  expect(parsePilotTermUsd('0.3')).toBe(30);
  expect(parsePilotTermUsd('21474836.47')).toBe(2_147_483_647);
  for (const value of ['', '1e4', '1.001', '-0', '21474836.48']) expect(parsePilotTermUsd(value)).toBeNull();
  expect(parsePilotTermTime(input.effectiveAt)).toBe(Date.parse('2026-11-18T16:00:00Z'));
  for (const value of ['2026-02-30T12:00Z', '2026-11-18T12:00', '2026-11-18T25:00Z']) {
    expect(parsePilotTermTime(value)).toBeNaN();
  }
});

it('requires actual backend current and planned terms for the selected organization', async () => {
  const then = { id: 'ba5f1410-bffb-4eb4-a617-4707241680b5', ...input, effectiveAt: '2026-11-19T16:00:00Z' };
  const snapshot = { organizationId: org, asOf, currency: 'USD', latest: then, effective: event };
  apiFetch.mockResolvedValueOnce(data(snapshot));
  await expect(getStaffPilotTerms(org)).resolves.toEqual(snapshot);
  expect(apiFetch).toHaveBeenLastCalledWith(`/api/staff/revenue/organizations/${org}/pilot-terms/latest`, { cache: 'no-store' });
  for (const invalid of [{ ...snapshot, organizationId: 'different' }, { ...snapshot, currency: 'EUR' },
    { ...snapshot, effective: then }, { ...snapshot, latest: event, effective: null },
    { ...snapshot, latest: { ...event, recurringDiscountCents: event.monthlyBaseCents } },
    { ...snapshot, latest: event, effective: { ...event, documentSha256: 'c'.repeat(64) } }]) {
    apiFetch.mockResolvedValueOnce(data(invalid));
    await expect(getStaffPilotTerms(org)).rejects.toThrow('readback was incomplete');
  }
});

it('does not trust a write or fresh readback for a different amount, source, or target', async () => {
  apiFetch.mockResolvedValueOnce(data({ ...event, organizationId: org }));
  await expect(recordStaffPilotTerm(org, input)).resolves.toBe(id);
  expect(apiFetch).toHaveBeenLastCalledWith(`/api/staff/revenue/organizations/${org}/pilot-terms`,
    { method: 'POST', body: JSON.stringify(input), cache: 'no-store' });
  apiFetch.mockResolvedValueOnce(data({ ...event, organizationId: 'other' }));
  await expect(recordStaffPilotTerm(org, input)).rejects.toThrow('did not match');
  apiFetch.mockResolvedValueOnce(data({ ...event, organizationId: org, monthlyBaseCents: 50_000 }));
  await expect(recordStaffPilotTerm(org, input)).rejects.toThrow('did not match');
  const snapshot = { organizationId: org, asOf, currency: 'USD' as const, latest: event, effective: event };
  expect(confirmsPilotTermReadback(snapshot, id, input)).toBe(true);
  expect(confirmsPilotTermReadback(snapshot, id, { ...input, documentSha256: 'c'.repeat(64) })).toBe(false);
  expect(confirmsPilotTermReadback(snapshot, id, { ...input, documentReference: 'unrelated' })).toBe(false);
});
