import { IsIn, IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';
import type { OrganizationServiceStatus } from '../../organizations/entities/organization-service-access.entity';

export class ChangeServiceAccessDto {
  @IsIn(['active', 'suspended'])
  status: OrganizationServiceStatus;

  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;

  @IsInt()
  @Min(0)
  expectedVersion: number;
}
