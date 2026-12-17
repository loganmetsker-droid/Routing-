import { IsInt, IsString, MaxLength, Min } from 'class-validator';

export class RenameSupportJobDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  @IsString()
  @MaxLength(200)
  expectedCustomerName: string;

  @IsString()
  @MaxLength(200)
  customerName: string;
}
