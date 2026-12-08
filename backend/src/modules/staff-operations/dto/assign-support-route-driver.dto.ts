import { IsISO8601, IsUUID } from 'class-validator';

export class AssignSupportRouteDriverDto {
  @IsUUID()
  driverId: string;

  @IsISO8601({ strict: true })
  expectedUpdatedAt: string;
}
