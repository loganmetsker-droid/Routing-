import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, ValidateNested } from 'class-validator';
import { CreateJobDto } from './create-job.dto';
import { MAX_JOBS_PER_IMPORT } from '@shared/contracts';

export { MAX_JOBS_PER_IMPORT } from '@shared/contracts';

export class ImportJobsDto {
  @ApiPropertyOptional({
    description: `Jobs to import (at most ${MAX_JOBS_PER_IMPORT}; validated like CreateJobDto)`,
    type: () => [CreateJobDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_JOBS_PER_IMPORT)
  @ValidateNested({ each: true })
  @Type(() => CreateJobDto)
  jobs?: CreateJobDto[];
}

