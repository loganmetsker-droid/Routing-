import { describe, expect, it, vi } from 'vitest';
import { JobsService } from './jobs.service';

describe('Queue tenant isolation', () => {
  const entry = (id: string) => ({ id, data: { jobId: id }, progress: () => 0 });
  function fixture() {
    const batch = [entry('owned-job'), entry('foreign-job')];
    const queue = Object.fromEntries(['getWaiting', 'getActive', 'getCompleted', 'getFailed', 'getDelayed']
      .map((key) => [key, vi.fn(async () => batch)]));
    queue.getJobCounts = vi.fn(async () => ({ waiting: 2 }));
    const repository = { find: vi.fn(async () => [{ id: 'owned-job' }]) };
    const service = Object.assign(Object.create(JobsService.prototype), { jobQueue: queue, jobRepository: repository });
    return { service, queue, repository };
  }
  it('filters every queue state by database ownership and bounds reads', async () => {
    const { service, queue, repository } = fixture();
    const result = await service.getQueueStatus({ organizationId: 'org-a' });
    expect(repository.find.mock.calls[0][0].where.organizationId).toBe('org-a');
    for (const key of ['waiting', 'active', 'completed', 'failed', 'delayed']) {
      expect(result[key].map((item: any) => item.id)).toEqual(['owned-job']);
      expect(result.counts[key]).toBe(1);
    }
    expect(queue.getWaiting).toHaveBeenCalledWith(0, 99);
    expect(result.sampled).toBe(true);
    expect(JSON.stringify(result)).not.toContain('foreign-job');
  });
  it('rejects a caller with missing tenant scope', async () => {
    const { service, queue } = fixture();
    await expect(service.getQueueStatus({})).rejects.toThrow('Organization scope required');
    expect(queue.getWaiting).not.toHaveBeenCalled();
  });
  it('health checks request counts only and never load payloads', async () => {
    const { service, queue, repository } = fixture();
    const result = await service.getQueueStatus();
    expect(result.waiting).toEqual([]);
    expect(queue.getWaiting).not.toHaveBeenCalled();
    expect(repository.find).not.toHaveBeenCalled();
  });
});
