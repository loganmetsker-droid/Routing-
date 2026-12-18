import { Roles } from '../../common/decorators/roles.decorator';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Req,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiParam,
} from '@nestjs/swagger';
import { JobsService } from './jobs.service';
import { Job, JobStatus, JobPriority } from './entities/job.entity';
import { CreateJobDto } from './dto/create-job.dto';
import { ImportJobsDto } from './dto/import-jobs.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { AccessCodeCryptoService } from '../../common/security/access-code-crypto.service';

type AuthenticatedRequest = {
  user?: {
    userId?: string;
    organizationId?: string;
    roles?: string[];
  };
};

@ApiTags('jobs')
@Roles('OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER')
@Controller('jobs')
@ApiBearerAuth()
export class JobsController {
  constructor(
    private readonly jobsService: JobsService,
    private readonly accessCodes: AccessCodeCryptoService,
  ) {}

  private maskJob(job: Job): Job {
    const {cargoConfirmation: _receipt, ...visible} = job;
    return {
      ...visible,
      routingRequirements: this.accessCodes.mask(job.routingRequirements),
    } as Job;
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @ApiOperation({ summary: 'Create a new job' })
  @ApiResponse({ status: 201, description: 'Job created successfully', type: Job })
  @ApiResponse({ status: 400, description: 'Invalid input data or validation failed' })
  async create(
    @Req() req: AuthenticatedRequest,
    @Body() createJobDto: CreateJobDto,
  ): Promise<{ job: Job }> {
    const job = await this.jobsService.create(createJobDto, req.user);
    return { job: this.maskJob(job) };
  }

  @Post('import')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @ApiOperation({ summary: 'Import multiple jobs' })
  @ApiResponse({ status: 201, description: 'Jobs imported successfully' })
  async importJobs(
    @Req() req: AuthenticatedRequest,
    @Body() body: ImportJobsDto,
  ): Promise<{ jobs: Job[]; count: number }> {
    const jobs = await this.jobsService.importJobs(body.jobs ?? [], req.user);
    return { jobs: jobs.map((job) => this.maskJob(job)), count: jobs.length };
  }

  @Get()
  @ApiOperation({ summary: 'Get all jobs' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: JobStatus,
    description: 'Filter by job status',
  })
  @ApiQuery({
    name: 'priority',
    required: false,
    enum: JobPriority,
    description: 'Filter by job priority',
  })
  @ApiResponse({ status: 200, description: 'List of jobs', type: [Job] })
  findAll(
    @Req() req: AuthenticatedRequest,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
  ): Promise<{ jobs: Job[] }> {
    return this.jobsService.findAll(status, priority, undefined, undefined, undefined, req.user)
      .then((jobs) => ({ jobs: jobs.map((job) => this.maskJob(job)) }));
  }

  @Get('cargo-profiles')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  async cargoProfiles(@Req() req: AuthenticatedRequest) {
    return { profiles: await this.jobsService.listCargoProfiles(req.user) };
  }

  @Post('cargo-profiles')
  @Roles('OWNER', 'ADMIN')
  async approveCargoProfile(@Req() req: AuthenticatedRequest, @Body() body: Record<string,unknown>) {
    return {profile: await this.jobsService.approveCargoProfile(body,req.user)};
  }

  @Post(':id/signature-policy')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  async setSignaturePolicy(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>) {
    return { job: this.maskJob(await this.jobsService.setSignaturePolicy(id, body, req.user)) };
  }

  @Post(':id/confirm-cargo')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  async confirmCargo(@Req() req: AuthenticatedRequest,@Param('id',ParseUUIDPipe) id:string,@Body() body:Record<string,unknown>) {
    return {job:this.maskJob(await this.jobsService.confirmCargo(id,body,req.user))};
  }

  @Get('statistics')
  @ApiOperation({ summary: 'Get job statistics' })
  @ApiResponse({
    status: 200,
    description: 'Job statistics by status and priority',
    schema: {
      type: 'object',
      properties: {
        byStatus: {
          type: 'object',
          additionalProperties: { type: 'number' },
        },
        byPriority: {
          type: 'object',
          additionalProperties: { type: 'number' },
        },
        total: { type: 'number' },
      },
    },
  })
  getStatistics(@Req() req: AuthenticatedRequest) {
    return this.jobsService.getStatistics(req.user);
  }

  @Get('pending')
  @ApiOperation({ summary: 'Get all pending jobs' })
  @ApiResponse({ status: 200, description: 'List of pending jobs', type: [Job] })
  findPending(@Req() req: AuthenticatedRequest): Promise<{ jobs: Job[] }> {
    return this.jobsService.findPending(req.user)
      .then((jobs) => ({ jobs: jobs.map((job) => this.maskJob(job)) }));
  }

  @Get('queue')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @ApiOperation({
    summary: 'Get BullMQ queue status for debugging',
    description: 'Returns current state of job queue including waiting, active, completed, and failed jobs',
  })
  @ApiResponse({
    status: 200,
    description: 'Queue status with job counts and details',
    schema: {
      type: 'object',
      properties: {
        waiting: { type: 'array' },
        active: { type: 'array' },
        completed: { type: 'array' },
        failed: { type: 'array' },
        delayed: { type: 'array' },
        counts: {
          type: 'object',
          properties: {
            waiting: { type: 'number' },
            active: { type: 'number' },
            completed: { type: 'number' },
            failed: { type: 'number' },
            delayed: { type: 'number' },
          },
        },
      },
    },
  })
  async getQueueStatus(@Req() req: AuthenticatedRequest) {
    return this.jobsService.getQueueStatus(req.user || {});
  }

  @Get('time-window')
  @ApiOperation({ summary: 'Get jobs within a time window' })
  @ApiQuery({
    name: 'start',
    required: true,
    description: 'Start of time window (ISO 8601)',
    example: '2024-01-15T00:00:00Z',
  })
  @ApiQuery({
    name: 'end',
    required: true,
    description: 'End of time window (ISO 8601)',
    example: '2024-01-15T23:59:59Z',
  })
  @ApiResponse({ status: 200, description: 'Jobs within time window', type: [Job] })
  @ApiResponse({ status: 400, description: 'Invalid date format' })
  findByTimeWindow(
    @Req() req: AuthenticatedRequest,
    @Query('start') start: string,
    @Query('end') end: string,
  ): Promise<Job[]> {
    return this.jobsService.findByTimeWindow(new Date(start), new Date(end), req.user)
      .then((jobs) => jobs.map((job) => this.maskJob(job)));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a job by ID' })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Job found', type: Job })
  @ApiResponse({ status: 404, description: 'Job not found' })
  async findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ job: Job }> {
    const job = await this.jobsService.findOne(id, req.user);
    return { job: this.maskJob(job) };
  }

  @Put(':id')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @ApiOperation({ summary: 'Update a job' })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Job updated successfully', type: Job })
  @ApiResponse({ status: 404, description: 'Job not found' })
  @ApiResponse({ status: 400, description: 'Invalid input data or validation failed' })
  update(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateJobDto: UpdateJobDto,
  ): Promise<{ job: Job }> {
    return this.jobsService.update(id, updateJobDto, req.user)
      .then((job) => ({ job: this.maskJob(job) }));
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @ApiOperation({ summary: 'Partially update a job' })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Job updated successfully', type: Job })
  @ApiResponse({ status: 404, description: 'Job not found' })
  @ApiResponse({ status: 400, description: 'Invalid input data or validation failed' })
  patch(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateJobDto: UpdateJobDto,
  ): Promise<{ job: Job }> {
    return this.jobsService.update(id, updateJobDto, req.user)
      .then((job) => ({ job: this.maskJob(job) }));
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN', 'DISPATCHER')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a job (soft delete)' })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Job deleted successfully' })
  @ApiResponse({ status: 404, description: 'Job not found' })
  remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.jobsService.remove(id, req.user);
  }
}
