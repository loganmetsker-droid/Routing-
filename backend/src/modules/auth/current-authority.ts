import { UnauthorizedException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AppUser } from '../organizations/entities/app-user.entity';
import { OrganizationMembership } from '../organizations/entities/organization-membership.entity';
import { assertOrganizationServiceActive } from '../organizations/service-access';

const allowedRoles = new Set(['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER', 'DRIVER']);
export function currentMembershipRoles(membership: Pick<OrganizationMembership, 'roles' | 'role'>): string[] {
  const roles = Array.isArray(membership.roles) ? membership.roles : [];
  if (!roles.length || roles.some((role) => !allowedRoles.has(role))) return [];
  return [...new Set(roles)];
}

export async function readCurrentAuthority(manager: EntityManager, userId: string, organizationId: string) {
  if (!userId || !organizationId) throw new UnauthorizedException('Current membership is required');
  try {
    const [user, membership] = await Promise.all([
      manager.getRepository(AppUser).findOne({ where: { id: userId, isActive: true } }),
      manager.getRepository(OrganizationMembership).findOne({ where: { userId, organizationId } }),
    ]);
    if (!user?.isActive || !membership) throw new Error('Inactive authority');
    const roles = currentMembershipRoles(membership);
    if (!roles.length) throw new Error('Invalid roles');
    await assertOrganizationServiceActive(manager, organizationId);
    return { user, membership, roles };
  } catch {
    throw new UnauthorizedException('Current membership is unavailable');
  }
}
