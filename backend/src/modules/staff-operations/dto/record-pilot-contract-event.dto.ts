import { IsIn, IsInt, IsISO8601, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

export class RecordPilotContractEventDto {
  @IsIn(['contract', 'terminated'])
  kind: 'contract' | 'terminated';

  @IsISO8601({ strict: true })
  effectiveAt: string;

  @IsString()
  @MinLength(3)
  @MaxLength(200)
  documentReference: string;

  @Matches(/^[a-f0-9]{64}$/)
  documentSha256: string;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  monthlyBaseCents: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  recurringDiscountCents: number;

  // Required null on first event, otherwise the latest event ID.
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  expectedPreviousEventId: string | null;
}
