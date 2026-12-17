import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { DispatchController } from './dispatch.controller';
import { DispatchService } from './dispatch.service';
import { OptimizationJobLifecycleService } from './services/optimization-job-lifecycle.service';

function makeController(jobs: OptimizationJobLifecycleService): DispatchController {
  const dispatchService = Object.create(DispatchService.prototype) as DispatchService;
  Reflect.set(dispatchService, 'optimizationJobs', jobs);
  return new DispatchController(dispatchService, undefined as never, undefined as never);
}

describe('optimizer job tenant boundary', () => {
  it('filters by caller organization before applying the list limit', () => {
    const jobs = new OptimizationJobLifecycleService();
    const own = jobs.create({
      organizationId: 'org-own', kind: 'global-route', jobIds: ['own-job'],
    });
    jobs.create({
      organizationId: 'org-other', kind: 'global-route', jobIds: ['foreign-job'],
    });
    jobs.create({ kind: 'global-route', jobIds: ['unscoped-job'] });

    const response = makeController(jobs).getOptimizationJobs(
      { user: { organizationId: 'org-own' } }, '1',
    );
    expect(response.jobs).toEqual([own]);
  });

  it('fails closed when the caller has no tenant context', () => {
    const jobs = new OptimizationJobLifecycleService();
    jobs.create({ organizationId: 'org-other', kind: 'single-route' });

    expect(() => makeController(jobs).getOptimizationJobs({ user: {} }, '10'))
      .toThrow(ForbiddenException);
    expect(() => jobs.list('')).toThrow(ForbiddenException);
  });
});
