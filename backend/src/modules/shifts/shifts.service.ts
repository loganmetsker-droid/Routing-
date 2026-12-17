import {
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository, LessThan, IsNull, FindOptionsWhere } from 'typeorm';
import { Shift } from '../drivers/entities/shift.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { CreateShiftDto } from '../drivers/dto/create-shift.dto';
import { Organization } from '../organizations/entities/organization.entity';
import { activeRouteReservations } from '../planning/route-reservation';

export type ShiftActor = { organizationId?: string };

@Injectable()
export class ShiftsService {
  private readonly logger = new Logger(ShiftsService.name);

  constructor(
    @InjectRepository(Shift)
    private readonly shiftRepository: Repository<Shift>,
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

  /** Serialize with route publication before reading any reservation. READ COMMITTED
   * gives a waiter a fresh view in the statement following the organization lock. */
  private write<T>(actor: ShiftActor | undefined, run: (manager: EntityManager) => Promise<T>): Promise<T> {
    const organizationId = this.organizationId(actor);
    return this.shiftRepository.manager.transaction('READ COMMITTED', async manager => {
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      return run(manager);
    });
  }

  private async assertAvailable(manager: EntityManager, organizationId: string,
    driverId: string, vehicleId: string | undefined, start: Date, end: Date, startingId?: string) {
    const collisions = manager.getRepository(Shift).createQueryBuilder('s')
      .innerJoin('s.driver', 'driver')
      .leftJoin('s.vehicle', 'vehicle')
      .where('driver.organization_id = :organizationId AND (s.vehicle_id IS NULL OR vehicle.organization_id = :organizationId)', { organizationId })
      .andWhere('(s.driver_id = :driverId OR s.vehicle_id = :vehicleId)', { driverId, vehicleId: vehicleId ?? null })
      .andWhere('s.status IN (:...active)', { active: ['scheduled', 'in_progress'] })
      .andWhere(startingId
        ? "(s.status = 'in_progress' OR (s.scheduled_start < :end AND s.scheduled_end > :start))"
        : '(s.scheduled_start < :end AND s.scheduled_end > :start)', { start, end });
    if (startingId) collisions.andWhere('s.id <> :startingId', { startingId });
    if (await collisions.getExists()) throw new ConflictException('Driver or vehicle already has a conflicting shift');

    const routes = await activeRouteReservations(manager, organizationId, [driverId], vehicleId ? [vehicleId] : []);
    for (const route of routes) {
      // A planned return frees a scheduling slot, not a driver or truck still on the road.
      // A live start may share that route only with its own fully covering shift below.
      const liveHandoff = startingId !== undefined && route.inProgress;
      if (!liveHandoff && (route.start >= end.getTime() || route.end <= start.getTime())) continue;
      // A shift may cover already-published work for the same crew. A driver-only
      // shift can cover that driver's existing truck; it does not reserve any truck itself.
      if (route.driverId === driverId && (!vehicleId || route.vehicleId === vehicleId)
        && route.start >= start.getTime() && route.end <= end.getTime()) continue;
      throw new ConflictException('Driver or vehicle has a conflicting published route');
    }
  }

  async create(createShiftDto: CreateShiftDto, actor?: ShiftActor): Promise<Shift> {
    return this.write(actor, async manager => {
      const organizationId = this.organizationId(actor);
      const { driverId, vehicleId } = createShiftDto;
      if (!await manager.getRepository(Driver).findOne({ where: { id: driverId, organizationId } })) {
        throw new NotFoundException(`Driver with ID ${driverId} not found`);
      }
      if (vehicleId && !await manager.getRepository(Vehicle).findOne({ where: { id: vehicleId, organizationId } })) {
        throw new NotFoundException(
          `Vehicle with ID ${vehicleId} not found`,
        );
      }
      // A repeated civil time occurs twice at fall-back. Do not let the API
      // host timezone choose which instant a driver or vehicle is reserving.
      if (![createShiftDto.scheduledStart, createShiftDto.scheduledEnd].every(v => /(?:Z|[+-]\d{2}:?\d{2})$/i.test(v))) {
        throw new BadRequestException('Shift start and end must include a UTC offset or Z');
      }
      const start = new Date(createShiftDto.scheduledStart), end = new Date(createShiftDto.scheduledEnd);
      if (!(end.getTime() > start.getTime())) {
        throw new BadRequestException('Scheduled end time must be after scheduled start time');
      }
      await this.assertAvailable(manager, organizationId, driverId, vehicleId, start, end);
      const repository = manager.getRepository(Shift);
      return repository.save(repository.create({
        ...createShiftDto, scheduledStart: start, scheduledEnd: end,
        status: 'scheduled', shiftType: createShiftDto.shiftType || 'regular',
        totalBreakMinutes: 0, deliveriesCompleted: 0,
      }));
    });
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

    return this.findScoped(this.shiftRepository, id, actor);
  }

  private async findScoped(repository: Repository<Shift>, id: string, actor?: ShiftActor): Promise<Shift> {
    const shift = await repository.findOne({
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

    return this.write(actor, async manager => {
      const repository = manager.getRepository(Shift);
      const shift = await this.findScoped(repository, id, actor);
      if (shift.status !== 'scheduled') {
        throw new BadRequestException(`Shift cannot be started. Current status: ${shift.status}`);
      }
      await this.assertAvailable(manager, this.organizationId(actor), shift.driverId, shift.vehicleId,
        shift.scheduledStart, shift.scheduledEnd, shift.id);
      shift.actualStart = new Date();
      shift.status = 'in_progress';
      return repository.save(shift);
    });
  }

  /**
   * End a shift (set actual_end and change status to completed)
   */
  async endShift(id: string, actor?: ShiftActor): Promise<Shift> {
    this.logger.log(`Ending shift: ${id}`);

    return this.write(actor, async manager => {
      const repository = manager.getRepository(Shift);
      const shift = await this.findScoped(repository, id, actor);
      if (shift.status !== 'in_progress') {
        throw new BadRequestException(`Shift cannot be ended. Current status: ${shift.status}`);
      }
      if (!shift.actualStart) throw new BadRequestException('Shift has not been started yet');
      shift.actualEnd = new Date();
      shift.status = 'completed';
      return repository.save(shift);
    });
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

    // Release only the in-progress row we observed; a concurrent cancellation
    // or manual completion is not a pending write to be resurrected/overwritten.
    let completed = 0;
    for (const shift of expiredShifts) {
      const result = await this.shiftRepository.update({id: shift.id, status: 'in_progress', scheduledEnd: LessThan(now)},
        {status: 'completed', actualEnd: shift.actualEnd ?? shift.scheduledEnd});
      completed += result.affected || 0;
    }

    this.logger.log(`Auto-completed ${completed} shifts`);
    return completed;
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

    return this.write(actor, async manager => {
      const repository = manager.getRepository(Shift);
      const shift = await this.findScoped(repository, id, actor);
      if (shift.status === 'completed') throw new BadRequestException('Cannot cancel a completed shift');
      shift.status = 'cancelled';
      if (reason) {
        shift.notes = shift.notes
          ? `${shift.notes}\n\nCancellation reason: ${reason}`
          : `Cancellation reason: ${reason}`;
      }
      return repository.save(shift);
    });
  }
}
