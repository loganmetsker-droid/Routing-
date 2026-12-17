import { IsIn, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class SettleProofUploadIntentDto {
  @Matches(/^[0-9a-f]{64}$/)
  expectedUriSha256: string;

  @IsIn(['present', 'absent'])
  expectedPresence: 'present' | 'absent';

  @IsString()
  @MinLength(20)
  @MaxLength(500)
  @Matches(/^[^\u0000-\u001f\u007f]+$/)
  reason: string;
}
