import { BadRequestException } from '@nestjs/common';
import { DispatchService } from './dispatch.service';

describe('DispatchService direct route driver validation', () => {
  const organizationId = 'org-1';
  const driverId = '11111111-1111-4111-8111-111111111111';

  function fixture(driver: Record<string, unknown> | null) {
    const optimizationJobs = { create: jest.fn(() => ({ id: 'optimization-1' })), update: jest.fn() };
    const driverRepository = { findOne: jest.fn(async ({ where }: any) =>
      driver?.id === where.id && driver?.organizationId === where.organizationId ? driver : null),
    };
    const service = Object.assign(Object.create(DispatchService.prototype), {
      logger: { log: jest.fn() },
      configService: { get: jest.fn(() => undefined) },
      vehicleRepository: { findOne: jest.fn(async () => ({ id: 'vehicle-1', organizationId })) },
      jobRepository: { findByIds: jest.fn(async () => [{ id: 'job-1', organizationId, status: 'pending' }]) },
      driverRepository,
      optimizationJobs,
      callRoutingService: jest.fn(async () => { throw new Error('optimizer reached'); }),
    }) as DispatchService;
    return { service, optimizationJobs, driverRepository };
  }

  it.each([
    { name: 'missing driver', driver: null },
    { name: 'foreign driver', driver: { id: driverId, organizationId: 'org-2', employmentStatus: 'active' } },
    { name: 'inactive driver', driver: { id: driverId, organizationId, employmentStatus: 'inactive' } },
  ])('rejects a $name before creating an optimizer job', async ({ driver }) => {
    const { service, optimizationJobs } = fixture(driver);
    await expect(service.create({ vehicleId: 'vehicle-1', jobIds: ['job-1'], driverId }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(optimizationJobs.create).not.toHaveBeenCalled();
  });

  it('accepts an active driver from the route organization and reaches optimization', async () => {
    const { service, optimizationJobs, driverRepository } = fixture({
      id: driverId, organizationId, employmentStatus: 'active',
    });
    await expect(service.create({ vehicleId: 'vehicle-1', jobIds: ['job-1'], driverId }))
      .rejects.toThrow('optimizer reached');
    expect(driverRepository.findOne).toHaveBeenCalledWith({ where: { id: driverId, organizationId } });
    expect(optimizationJobs.create).toHaveBeenCalledTimes(1);
  });
});
