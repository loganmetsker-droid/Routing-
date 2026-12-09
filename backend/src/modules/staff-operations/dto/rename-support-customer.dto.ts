import { IsString, MaxLength, MinLength } from 'class-validator';

/** Only this customer field is currently approved for audited support writes. */
export class RenameSupportCustomerDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  expectedName: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name: string;
}
