import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './apiClient';
import { getStaffOrganizationEvaluation, getStaffRevenueOverview, recordStaffEvaluation } from './staffRevenue';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./apiClient', async (load) => ({ ...(await load<typeof import('./apiClient')>()), apiFetchResponse: apiFetch }));

const response = (data: unknown) => ({ json: async () => ({ data, meta: {}, error: null }) });
const overview = () => ({
  asOf: new Date().toISOString(), currency: 'USD', source: 'approved_signed_order_terms',
  contractedMrrCents: 79_900, contractedArrCents: 958_800, contractedCustomers: 1,
  newContractedCustomers30d: 1,
  collectedRecurring: { state: 'unavailable', reason: 'verified_invoice_line_reconciliation_pending' },
  approvedEvaluations: { state: 'unavailable', reason: 'approved_evaluation_source_pending' },
});

describe('staff contracted revenue client', () => {
  beforeEach(() => apiFetch.mockReset());

  it('reads only the staff overview and keeps collections explicitly unavailable', async () => {
    apiFetch.mockResolvedValueOnce(response(overview()));
    await expect(getStaffRevenueOverview()).resolves.toMatchObject({
      contractedMrrCents: 79_900, contractedArrCents: 958_800,
      collectedRecurring: { state: 'unavailable' },
    });
    expect(apiFetch).toHaveBeenCalledWith('/api/staff/revenue/overview');
  });

  it('rejects mismatched ARR or an unsupported paid claim rather than displaying financial data', async () => {
    apiFetch.mockResolvedValueOnce(response({ ...overview(), contractedArrCents: 1 }));
    await expect(getStaffRevenueOverview()).rejects.toThrow('incomplete or inconsistent');
    apiFetch.mockResolvedValueOnce(response({ ...overview(), collectedRecurring: { state: 'paid', cents: 100 } }));
    await expect(getStaffRevenueOverview()).rejects.toThrow('incomplete or inconsistent');
  });

  it('accepts only exact, bounded 30-day provider-backed collections', async () => {
    const baseline = overview();
    const collected = { state: 'available', source: 'verified_stripe_invoice_payments', amountCents: 39_900,
      windowStart: new Date(Date.parse(baseline.asOf) - 30 * 86_400_000).toISOString(),
      windowEnd: baseline.asOf, mode: 'test' };
    apiFetch.mockResolvedValueOnce(response({ ...baseline, collectedRecurring: collected }));
    await expect(getStaffRevenueOverview()).resolves.toMatchObject({
      collectedRecurring: { state: 'available', amountCents: 39_900 },
    });
    apiFetch.mockResolvedValueOnce(response({ ...baseline, collectedRecurring: {
      ...collected, windowStart: new Date(Date.parse(collected.windowStart) + 1).toISOString(),
    } }));
    await expect(getStaffRevenueOverview()).rejects.toThrow('incomplete or inconsistent');
    apiFetch.mockResolvedValueOnce(response({ ...baseline, collectedRecurring: {
      ...collected, amountCents: -10_000,
    } }));
    await expect(getStaffRevenueOverview()).resolves.toMatchObject({
      collectedRecurring: { state: 'available', amountCents: -10_000 },
    });
    apiFetch.mockResolvedValueOnce(response({ ...baseline, collectedRecurring: {
      ...collected, amountCents: Number.MIN_SAFE_INTEGER - 1,
    } }));
    await expect(getStaffRevenueOverview()).rejects.toThrow('incomplete or inconsistent');
  });

  it('accepts only bounded integer counts from the approved evaluation ledger', async () => {
    apiFetch.mockResolvedValueOnce(response({ ...overview(), approvedEvaluations: {
      state: 'available', activeCount: 2, newApproved30d: 3,
    } }));
    await expect(getStaffRevenueOverview()).resolves.toMatchObject({
      approvedEvaluations: { state: 'available', activeCount: 2, newApproved30d: 3 },
    });
    apiFetch.mockResolvedValueOnce(response({ ...overview(), approvedEvaluations: {
      state: 'available', activeCount: 0, newApproved30d: 0.5,
    } }));
    await expect(getStaffRevenueOverview()).rejects.toThrow('incomplete or inconsistent');
  });

  it('propagates disabled and denied responses for a clear unavailable state', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError('Not enabled', 503));
    await expect(getStaffRevenueOverview()).rejects.toMatchObject({ status: 503 });
    apiFetch.mockRejectedValueOnce(new ApiError('Forbidden', 403));
    await expect(getStaffRevenueOverview()).rejects.toMatchObject({ status: 403 });
  });

  it('reads and records only an exact organization evaluation with explicit prior event', async () => {
    const organizationId = 'org-1';
    const now = new Date().toISOString();
    const end = new Date(Date.now() + 86_400_000).toISOString();
    apiFetch.mockResolvedValueOnce(response({ organizationId, asOf: now, state: 'none', latest: null }));
    await expect(getStaffOrganizationEvaluation(organizationId)).resolves.toMatchObject({ state: 'none' });
    const input = { kind: 'approved' as const, effectiveAt: now, scheduledEndAt: end,
      approvalReference: 'Approval EVAL-1', reason: 'Reviewed by the named pilot owner.',
      expectedPreviousEventId: null };
    apiFetch.mockResolvedValueOnce(response({ id: 'event-1', organizationId, kind: 'approved',
      effectiveAt: now, scheduledEndAt: end }));
    await expect(recordStaffEvaluation(organizationId, input)).resolves.toMatchObject({ id: 'event-1' });
    expect(apiFetch).toHaveBeenLastCalledWith('/api/staff/revenue/organizations/org-1/evaluations',
      { method: 'POST', body: JSON.stringify(input) });
  });

  it('refuses mismatched target and malformed evaluation readback', async () => {
    const now = new Date().toISOString();
    apiFetch.mockResolvedValueOnce(response({ organizationId: 'wrong-org', asOf: now, state: 'none', latest: null }));
    await expect(getStaffOrganizationEvaluation('org-1')).rejects.toThrow('different organization');
    apiFetch.mockResolvedValueOnce(response({ organizationId: 'org-1', asOf: now, state: 'active', latest: null }));
    await expect(getStaffOrganizationEvaluation('org-1')).rejects.toThrow('incomplete');
    apiFetch.mockResolvedValueOnce(response({ organizationId: 'wrong-org', id: 'event-1', kind: 'approved',
      effectiveAt: now, scheduledEndAt: now }));
    await expect(recordStaffEvaluation('org-1', { kind: 'approved', effectiveAt: now,
      scheduledEndAt: now, approvalReference: 'Approval EVAL-1',
      reason: 'Reviewed by the named pilot owner.', expectedPreviousEventId: null }))
      .rejects.toThrow('different organization');
  });
});
