import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { DispatchException, type DispatchExceptionStatus } from './entities/dispatch-exception.entity';

type TransitionInput = {
  exceptionId: string;
  organizationId: string;
  routeId: string;
  actorUserId?: string | null;
  status: Extract<DispatchExceptionStatus, 'ACKNOWLEDGED' | 'RESOLVED'>;
  expectedRevision?: number;
  requireOpen?: boolean;
};

// The caller must already hold the owning organization's and route's write locks.
// Keep customer and staff status changes on the same lifecycle path.
export async function transitionDispatchException(manager: EntityManager, input: TransitionInput) {
  const repository = manager.getRepository(DispatchException);
  const exception = await repository.findOne({
    where: { id: input.exceptionId, routeId: input.routeId, organizationId: input.organizationId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!exception) throw new NotFoundException(`Exception not found: ${input.exceptionId}`);
  if ((input.requireOpen && exception.status !== 'OPEN') ||
      (input.expectedRevision !== undefined && exception.revision !== input.expectedRevision)) {
    throw new ConflictException('Exception changed; refresh before saving');
  }
  exception.status = input.status;
  if (input.status === 'ACKNOWLEDGED') exception.acknowledgedByUserId = input.actorUserId || null;
  if (input.status === 'RESOLVED') {
    exception.resolvedByUserId = input.actorUserId || null;
    exception.resolvedAt = new Date();
  }
  return repository.save(exception);
}

export function exceptionTransitionEventType(status: TransitionInput['status']) {
  return status === 'ACKNOWLEDGED' ? 'exception.acknowledged' : 'exception.resolved';
}
