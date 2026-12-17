import { describe, expect, it } from 'vitest';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';
import { JobsController } from '../../modules/jobs/jobs.controller';
import { JobsResolver } from '../../modules/jobs/jobs.resolver';
import { VehiclesController } from '../../modules/vehicles/vehicles.controller';
import { VehiclesResolver } from '../../modules/vehicles/vehicles.resolver';
import { DriversController } from '../../modules/drivers/drivers.controller';
import { DriversResolver } from '../../modules/drivers/drivers.resolver';
import { CustomersController } from '../../modules/customers/customers.controller';
import { CustomersResolver } from '../../modules/customers/customers.resolver';

const surfaces = [
  [JobsController, ['create', 'importJobs', 'update', 'patch', 'remove', 'getQueueStatus'], 'http'],
  [VehiclesController, ['create', 'update', 'patch', 'remove'], 'http'],
  [DriversController, ['create', 'update', 'patch', 'remove'], 'http'],
  [CustomersController, ['create', 'update', 'remove'], 'http'],
  [JobsResolver, ['createJob', 'updateJob', 'deleteJob', 'updateJobBilling', 'updateJobLifecycle', 'cloneJob'], 'graphql'],
  [VehiclesResolver, ['createVehicle', 'updateVehicle', 'deleteVehicle'], 'graphql'],
  [DriversResolver, ['createDriver', 'updateDriver', 'deleteDriver'], 'graphql'],
  [CustomersResolver, ['createCustomer', 'updateCustomer', 'deleteCustomer'], 'graphql'],
] as const;

describe('Operational write authorization', () => {
  for (const [surface, methods, type] of surfaces) {
    for (const method of methods) {
      it(`${surface.name}.${method} rejects viewers/drivers and permits operators`, () => {
        const handler = (surface.prototype as any)[method];
        expect(handler, 'Test must target an actual handler').toBeTypeOf('function');
        const guard = new RolesGuard(new Reflector());
        for (const role of ['VIEWER', 'DRIVER', 'OWNER', 'ADMIN', 'DISPATCHER']) {
          const req = { user: { roles: [role] } };
          const args = [null, {}, { req }, {}];
          const context: any = {
            getType: () => type, getHandler: () => handler, getClass: () => surface,
            getArgs: () => args, getArgByIndex: (i: number) => args[i],
            switchToHttp: () => ({ getRequest: () => req }),
          };
          if (['VIEWER', 'DRIVER'].includes(role)) {
            expect(() => guard.canActivate(context)).toThrow('Insufficient permissions');
          } else {
            expect(guard.canActivate(context)).toBe(true);
          }
        }
      });
    }
  }
});
