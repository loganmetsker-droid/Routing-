import {
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, IsNull, FindOptionsWhere } from 'typeorm';
import { Shift } from '../drivers/entities/shift.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { CreateShiftDto } from '../drivers/dto/create-shift.dto';

export type ShiftActor = { organizationId?: string };

@Injectable()
export class ShiftsService {
  private readonly logger = new Logger(ShiftsService.name);

  constructor(
    @InjectRepository(Shift)
    private readonly shiftRepository: Repository<Shift>,
    @InjectRepository(Driver)
    private readonly driverRepository: Repository<Driver>,
    @InjectRepository(Vehicle)
    private readonly vehicleRepository: Repository<Vehicle>,
  ) {}

  private organizationId(actor?: ShiftActor): string {
    if (!actor?.organizationId) throw new ForbiddenException('Organization scope required');
    return actor.organizationId;
  }

  private scopedWhere(actor?: ShiftActor, extra: FindOptionsWhere<Shift> = {}): FindOptionsWhere<Shift>[] {
    const organizationId = this.organizationId(actor);
    return [
      { ...extra, driver: { organizationId }, vehicleId: IsNull() },
      { ...extra, driver: { organizationId }, vehicle: { organizationId } },
    ];
  }

  /**
   * Create a new shift with automatic status = "scheduled"
   */
  async create(createShiftDto: CreateShiftDto, actor?: ShiftActor): Promise<Shift> {
    const organizationId = this.organizationId(actor);
    this.logger.log(`Creating new shift for driver: ${createShiftDto.driverId}`);

    // Validate driver exists
    const driver = await this.driverRepository.findOne({
      where: { id: createShiftDto.driverId, organizationId },
    });

    if (!driver) {
      throw new NotFoundException(
        `Driver with ID ${createShiftDto.driverId} not found`,
      );
    }

    // Validate vehicle exists if provided
    if (createShiftDto.vehicleId) {
      const vehicle = await this.vehicleRepository.findOne({
        where: { id: createShiftDto.vehicleId, organizationId },
      });

      if (!vehicle) {
        throw new NotFoundException(
          `Vehicle with ID ${createShiftDto.vehicleId} not found`,
        );
      }
    }

    // Validate scheduled times
    const scheduledStart = new Date(createShiftDto.scheduledStart);
    const scheduledEnd = new Date(createShiftDto.scheduledEnd);

    if (scheduledEnd <= scheduledStart) {
      throw new BadRequestException(
        'Scheduled end time must be after scheduled start time',
      );
    }

    // Check for overlapping shifts for the same driver
    const overlappingShift = await this.shiftRepository
      .createQueryBuilder('shift')
      .where('shift.driver_id = :driverId', {
        driverId: createShiftDto.driverId,
      })
      .andWhere('shift.status NOT IN (:...statuses)', {
        statuses: ['completed', 'cancelled'],
      })
      .andWhere(
        '(shift.scheduled_start < :end AND shift.scheduled_end > :start)',
        {
          start: scheduledStart,
          end: scheduledEnd,
        },
      )
      .getOne();

    if (overlappingShift) {
      throw new ConflictException(
        `Driver already has a shift scheduled during this time period`,
      );
    }

    // Create shift with automatic "scheduled" status
    const shift = this.shiftRepository.create({
      ...createShiftDto,
      status: 'scheduled', // Automatically set to "scheduled"
      shiftType: createShiftDto.shiftType || 'regular',
      totalBreakMinutes: 0,
      deliveriesCompleted: 0,
    });

    const saved = await this.shiftRepository.save(shift);
    this.logger.log(`Shift created successfully with ID: ${saved.id}`);
    return saved;
  }

  /**
   * Find all shifts
   */
  async findAll(actor?: ShiftActor): Promise<Shift[]> {
    this.logger.log('Fetching all shifts');
    return this.shiftRepository.find({
      where: this.scopedWhere(actor),
      relations: ['driver', 'vehicle'],
      order: { shiftDate: 'DESC', scheduledStart: 'DESC' },
    });
  }

  /**
   * Find one shift by ID
   */
  async findOne(id: string, actor?: ShiftActor): Promise<Shift> {
    this.logger.log(`Fetching shift with ID: ${id}`);

    const shift = await this.shiftRepository.findOne({
      where: this.scopedWhere(actor, { id }),
      relations: ['driver', 'vehicle'],
    });

    if (!shift) {
      throw new NotFoundException(`Shift with ID ${id} not found`);
    }

    return shift;
  }

  /**
   * Find shifts by status
   */
  async findByStatus(status: string, actor?: ShiftActor): Promise<Shift[]> {
    this.logger.log(`Fetching shifts with status: ${status}`);
    return this.shiftRepository.find({
      where: this.scopedWhere(actor, { status }),
      relations: ['driver', 'vehicle'],
      order: { shiftDate: 'DESC', scheduledStart: 'DESC' },
    });
  }

  /**
   * Find shifts for a specific date
   */
  async findByDate(date: string, actor?: ShiftActor): Promise<Shift[]> {
    this.logger.log(`Fetching shifts for date: ${date}`);
    return this.shiftRepository.find({
      where: this.scopedWhere(actor, { shiftDate: new Date(date) }),
      relations: ['driver', 'vehicle'],
      order: { scheduledStart: 'ASC' },
    });
  }

  /**
   * Start a shift (set actual_start and change status to in_progress)
   */
  async startShift(id: string, actor?: ShiftActor): Promise<Shift> {
    this.logger.log(`Starting shift: ${id}`);

    const shift = await this.findOne(id, actor);

    if (shift.status !== 'scheduled') {
      throw new BadRequestException(
        `Shift cannot be started. Current status: ${shift.status}`,
      );
    }

    shift.actualStart = new Date();
    shift.status = 'in_progress';

    const updated = await this.shiftRepository.save(shift);
    this.logger.log(`Shift started: ${id}`);
    return updated;
  }

  /**
   * End a shift (set actual_end and change status to completed)
   */
  async endShift(id: string, actor?: ShiftActor): Promise<Shift> {
    this.logger.log(`Ending shift: ${id}`);

    const shift = await this.findOne(id, actor);

    if (shift.status !== 'in_progress') {
      throw new BadRequestException(
        `Shift cannot be ended. Current status: ${shift.status}`,
      );
    }

    if (!shift.actualStart) {
      throw new BadRequestException('Shift has not been started yet');
    }

    shift.actualEnd = new Date();
    shift.status = 'completed';

    const updated = await this.shiftRepository.save(shift);
    this.logger.log(`Shift ended: ${id}`);
    return updated;
  }

  /**
   * Auto-complete shifts that have passed their scheduled end time
   * This is called by the cron job
   */
  async autoCompleteExpiredShifts(): Promise<number> {
    this.logger.log('Running auto-completion for expired shifts');

    const now = new Date();

    // Find shifts that should be completed
    const expiredShifts = await this.shiftRepository.find({
      where: {
        scheduledEnd: LessThan(now),
        status: 'in_progress',
      },
    });

    if (expiredShifts.length === 0) {
      this.logger.log('No expired shifts found');
      return 0;
    }

    this.logger.log(`Found ${expiredShifts.length} expired shifts to complete`);

    // Update all expired shifts
    for (const shift of expiredShifts) {
      shift.status = 'completed';
      if (!shift.actualEnd) {
        shift.actualEnd = shift.scheduledEnd; // Use scheduled end if actual end not set
      }
      await this.shiftRepository.save(shift);
    }

    this.logger.log(`Auto-completed ${expiredShifts.length} shifts`);
    return expiredShifts.length;
  }

  /**
   * Get shift statistics
   */
  async getStatistics(actor?: ShiftActor): Promise<{
    total: number;
    scheduled: number;
    inProgress: number;
    completed: number;
    cancelled: number;
    noShow: number;
  }> {
    const [total, scheduled, inProgress, completed, cancelled, noShow] =
      await Promise.all([
        this.shiftRepository.count({ where: this.scopedWhere(actor) }),
        this.shiftRepository.count({ where: this.scopedWhere(actor, { status: 'scheduled' }) }),
        this.shiftRepository.count({ where: this.scopedWhere(actor, { status: 'in_progress' }) }),
        this.shiftRepository.count({ where: this.scopedWhere(actor, { status: 'completed' }) }),
        this.shiftRepository.count({ where: this.scopedWhere(actor, { status: 'cancelled' }) }),
        this.shiftRepository.count({ where: this.scopedWhere(actor, { status: 'no_show' }) }),
      ]);

    return {
      total,
      scheduled,
      inProgress,
      completed,
      cancelled,
      noShow,
    };
  }

  /**
   * Get active shifts (scheduled or in progress)
   */
  async getActiveShifts(actor?: ShiftActor): Promise<Shift[]> {
    this.logger.log('Fetching active shifts');
    return this.shiftRepository.find({
      where: [...this.scopedWhere(actor, { status: 'scheduled' }), ...this.scopedWhere(actor, { status: 'in_progress' })],
      relations: ['driver', 'vehicle'],
      order: { scheduledStart: 'ASC' },
    });
  }

  /**
   * Cancel a shift
   */
  async cancelShift(id: string, reason?: string, actor?: ShiftActor): Promise<Shift> {
    this.logger.log(`Cancelling shift: ${id}`);

    const shift = await this.findOne(id, actor);

    if (shift.status === 'completed') {
      throw new BadRequestException('Cannot cancel a completed shift');
    }

    shift.status = 'cancelled';
    if (reason) {
      shift.notes = shift.notes
        ? `${shift.notes}\n\nCancellation reason: ${reason}`
        : `Cancellation reason: ${reason}`;
    }

    const updated = await this.shiftRepository.save(shift);
    this.logger.log(`Shift cancelled: ${id}`);
    return updated;
  }
}
