import { IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class StartSupportSessionDto {
  @IsUUID()
  organizationId: string;

  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  ticketReference?: string;
}
