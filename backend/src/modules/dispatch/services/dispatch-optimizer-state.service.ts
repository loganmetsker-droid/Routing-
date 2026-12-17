import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  OptimizerEvent,
  OptimizerHealth,
} from '../dto/routing-service.dto';
import { DispatchEvent } from '../entities/dispatch-event.entity';
import { DispatchEventsService } from './dispatch-events.service';

const PUBLIC_FAILURE_MESSAGE = 'Optimization service is temporarily unavailable.';

function publicOptimizerEventMessage(event: Pick<OptimizerEvent, 'code' | 'level'>): string {
  if (event.level === 'error') return PUBLIC_FAILURE_MESSAGE;
  if (event.level === 'warning') return 'Optimization service needs attention.';
  if (event.code === 'ROUTING_SERVICE_OK') return 'Optimization service call succeeded.';
  return 'Optimization service status updated.';
}

@Injectable()
export class DispatchOptimizerStateService {
  private optimizerHealth: OptimizerHealth = {
    status: 'degraded',
    circuitOpen: false,
    consecutiveFailures: 0,
    lastCheckedAt: new Date(0).toISOString(),
    message: 'Optimizer has not been checked yet.',
  };
  private optimizerEvents: OptimizerEvent[] = [];

  constructor(
    @InjectRepository(DispatchEvent)
    private readonly dispatchEventRepository: Repository<DispatchEvent>,
    private readonly dispatchEvents: DispatchEventsService,
  ) {}

  async markSuccess() {
    const now = new Date().toISOString();
    this.optimizerHealth = {
      status: 'healthy',
      circuitOpen: false,
      consecutiveFailures: 0,
      lastCheckedAt: now,
      lastSuccessAt: now,
      lastFailureAt: this.optimizerHealth.lastFailureAt,
      message: 'Optimization service is responding normally.',
    };
    this.optimizerEvents.unshift({
      level: 'info',
      code: 'ROUTING_SERVICE_OK',
      message: 'Optimization service call succeeded.',
      fallbackUsed: false,
      timestamp: now,
    });
    this.optimizerEvents = this.optimizerEvents.slice(0, 200);
    await this.dispatchEvents.log({
      source: 'optimizer',
      level: 'info',
      code: 'ROUTING_SERVICE_OK',
      message: 'Optimization service call succeeded.',
      payload: {
        circuitOpen: this.optimizerHealth.circuitOpen,
        consecutiveFailures: this.optimizerHealth.consecutiveFailures,
        fallbackUsed: false,
      },
    });
  }

  async markFailure(_message: string) {
    const now = new Date().toISOString();
    const failures = this.optimizerHealth.consecutiveFailures + 1;
    this.optimizerHealth = {
      status: failures >= 3 ? 'unavailable' : 'degraded',
      circuitOpen: failures >= 5,
      consecutiveFailures: failures,
      lastCheckedAt: now,
      lastSuccessAt: this.optimizerHealth.lastSuccessAt,
      lastFailureAt: now,
      message: PUBLIC_FAILURE_MESSAGE,
    };
    this.optimizerEvents.unshift({
      level: 'error',
      code: 'ROUTING_SERVICE_FAILURE',
      message: PUBLIC_FAILURE_MESSAGE,
      fallbackUsed: true,
      timestamp: now,
    });
    this.optimizerEvents = this.optimizerEvents.slice(0, 200);
    await this.dispatchEvents.log({
      source: 'optimizer',
      level: 'error',
      code: 'ROUTING_SERVICE_FAILURE',
      message: PUBLIC_FAILURE_MESSAGE,
      payload: {
        circuitOpen: this.optimizerHealth.circuitOpen,
        consecutiveFailures: this.optimizerHealth.consecutiveFailures,
        fallbackUsed: true,
      },
    });
  }

  getHealth(): OptimizerHealth {
    return {
      ...this.optimizerHealth,
      message: this.optimizerHealth.lastFailureAt && this.optimizerHealth.status !== 'healthy'
        ? PUBLIC_FAILURE_MESSAGE : this.optimizerHealth.message,
    };
  }

  async getEvents(limit = 50): Promise<OptimizerEvent[]> {
    const capped = Math.max(1, Math.min(200, limit));
    const persisted = await this.dispatchEventRepository.find({
      where: { source: 'optimizer' },
      order: { createdAt: 'DESC' },
      take: capped,
    });
    if (persisted.length > 0) {
      return persisted.map((event) => ({
        level: event.level as 'info' | 'warning' | 'error',
        code: event.code,
        message: publicOptimizerEventMessage(event),
        fallbackUsed: Boolean(
          event.payload?.fallbackUsed || event.level === 'error',
        ),
        timestamp: event.createdAt.toISOString(),
      }));
    }
    return this.optimizerEvents.slice(0, capped).map((event) => ({
      ...event,
      message: publicOptimizerEventMessage(event),
    }));
  }
}
