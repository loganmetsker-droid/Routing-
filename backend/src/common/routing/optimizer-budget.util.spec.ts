import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateGlobalRouteDto } from '../../modules/dispatch/dto/create-global-route.dto';
import { GenerateRoutePlanDto } from '../../modules/planning/dto/generate-route-plan.dto';
import { optimizerBudgetError } from './optimizer-budget.util';

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

describe('optimizer budget', () => {
  it('limits individual arrays and the quadratic matrix without rejecting the boundary', () => {
    expect(optimizerBudgetError(1, 101)).toMatch(/100 stops/);
    expect(optimizerBudgetError(21, 1)).toMatch(/20 vehicles/);
    expect(optimizerBudgetError(20, 61)).toMatch(/matrix cells/);
    expect(optimizerBudgetError(20, 60)).toBeNull();
  });

  it('rejects oversized public global route arrays at DTO validation', async () => {
    const instance = plainToInstance(CreateGlobalRouteDto, {
      vehicleIds: [id(1)],
      jobIds: Array.from({ length: 101 }, (_, index) => id(index + 10)),
    });
    const errors = await validate(instance);
    expect(errors.some((error) => error.property === 'jobIds')).toBe(true);
  });

  it('rejects oversized selected planner arrays at DTO validation', async () => {
    const instance = plainToInstance(GenerateRoutePlanDto, {
      serviceDate: '2026-05-10',
      vehicleIds: Array.from({ length: 21 }, (_, index) => id(index + 1)),
    });
    const errors = await validate(instance);
    expect(errors.some((error) => error.property === 'vehicleIds')).toBe(true);
  });
});
