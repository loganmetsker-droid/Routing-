import { IsIn, IsISO8601, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class RecordPilotEvaluationEventDto {
  @IsIn(['approved', 'ended'])
  kind: 'approved' | 'ended';

  @IsISO8601({ strict: true })
  effectiveAt: string;

  @ValidateIf((_, value) => value !== null)
  @IsISO8601({ strict: true })
  scheduledEndAt: string | null;

  @IsString()
  @MinLength(3)
  @MaxLength(200)
  approvalReference: string;

  @IsString()
  @MinLength(20)
  @MaxLength(500)
  @Matches(/^[^\r\n\u0000-\u001f\u007f]+$/)
  reason: string;

  // Required null on first event, otherwise the latest event ID.
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  expectedPreviousEventId: string | null;
}
