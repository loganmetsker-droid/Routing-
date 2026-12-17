import { IsInt, Min } from 'class-validator';

export class AcknowledgeSupportExceptionDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;
}
