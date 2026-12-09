import { describe, expect, it } from 'vitest';
import type { JobRecord } from '../services/api.types';
import { jobLane, jobAttentionLabel } from './jobsBoard';

const job = (overrides: Partial<JobRecord> = {}) => ({ id: 'test', status: 'pending', deliveryAddress: '123 Main', ...overrides }) as JobRecord;
describe('Jobs board lanes', () => {
  it('never assumes readiness when evidence is absent', () => expect(jobLane(job())).toBe('needs'));
  it('uses explicit routable evidence', () => expect(jobLane(job({ routingReadiness: { status: 'routable' } as JobRecord['routingReadiness'] }))).toBe('ready'));
  it('recognizes actual route associations', () => {
    expect(jobLane(job({ assignedRouteId: 'route-1' }))).toBe('assigned');
    expect(jobLane(job(), true)).toBe('assigned');
  });
  it('keeps terminal jobs out of operational lanes even with routes', () => {
    for (const status of ['completed', 'cancelled', 'failed', 'archived']) expect(jobLane(job({ status }), true)).toBe('closed');
  });
  it('calls out missing address and incomplete windows', () => {
    expect(jobAttentionLabel(job({ deliveryAddress: '' }))).toBe('Missing delivery address');
    expect(jobAttentionLabel(job({ timeWindowStart: '09:00' }))).toBe('Missing time window');
  });
});
