import { ArrayMaxSize, IsArray, IsDateString, IsOptional, IsString, IsUUID } from 'class-validator';
import type { OptimizationObjective } from '../../../../../shared/contracts';
import { MAX_OPTIMIZER_STOPS, MAX_OPTIMIZER_VEHICLES } from '../../../common/routing/optimizer-budget.util';

export class GenerateRoutePlanDto {
  @IsDateString()
  serviceDate: string;

  @IsOptional()
  @IsUUID()
  depotId?: string;

  @IsOptional()
  @IsString()
  objective?: OptimizationObjective | string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_OPTIMIZER_STOPS)
  jobIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_OPTIMIZER_VEHICLES)
  vehicleIds?: string[];
}
