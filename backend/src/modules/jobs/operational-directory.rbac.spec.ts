import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { JobsController } from './jobs.controller';
import { JobsResolver } from './jobs.resolver';
import { CustomersController } from '../customers/customers.controller';
import { CustomersResolver } from '../customers/customers.resolver';
import { DriversController } from '../drivers/drivers.controller';
import { DriversResolver } from '../drivers/drivers.resolver';
import { VehiclesController } from '../vehicles/vehicles.controller';
import { VehiclesResolver } from '../vehicles/vehicles.resolver';

const expected = ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER'];

describe('operational directory RBAC', () => {
  it.each([
    JobsController,
    CustomersController,
    DriversController,
    VehiclesController,
    JobsResolver,
    CustomersResolver,
    DriversResolver,
    VehiclesResolver,
  ])('excludes DRIVER from the full %p directory surface', (target) => {
    expect(Reflect.getMetadata(ROLES_KEY, target)).toEqual(expected);
  });

  it('keeps job writes restricted to operational roles', () => {
    expect(Reflect.getMetadata(ROLES_KEY, JobsController.prototype.update)).toEqual([
      'OWNER', 'ADMIN', 'DISPATCHER',
    ]);
  });
});
