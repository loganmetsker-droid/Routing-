import { UnauthorizedException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { OrganizationServiceAccess } from './entities/organization-service-access.entity';

/** A missing row means the existing organization remains active after migration. */
export async function assertOrganizationServiceActive(manager: EntityManager, organizationId: string) {
  if (!organizationId) throw new UnauthorizedException('Organization is required');
  const record = await manager.getRepository(OrganizationServiceAccess).findOne({
    where: { organizationId },
  });
  if (record && record.status !== 'active') {
    throw new UnauthorizedException('Customer service is unavailable');
  }
  // Callers committing an action may need to bind later effects to this exact
  // service epoch, rather than whatever epoch exists after the transaction.
  return record?.version ?? 0;
}
