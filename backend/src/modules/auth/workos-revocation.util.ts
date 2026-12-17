import { UnauthorizedException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AppUser } from '../organizations/entities/app-user.entity';
import type { AuthSession } from './entities/auth-session.entity';
import { WorkosRevocation } from './entities/workos-revocation.entity';

export async function assertWorkosSessionAllowed(manager: EntityManager, session: Pick<AuthSession, 'authProvider' | 'providerSessionId'>, user: Pick<AppUser, 'authProvider' | 'externalId'>) {
  if (session.authProvider !== 'workos') return;
  if (!session.providerSessionId || user.authProvider !== 'workos' || !user.externalId) {
    throw new UnauthorizedException('Provider session identity is required');
  }
  const revoked = await manager.getRepository(WorkosRevocation).findOne({ where: [
    { kind: 'session', subjectId: session.providerSessionId },
    { kind: 'user', subjectId: user.externalId },
  ] });
  if (revoked) throw new UnauthorizedException('Provider session has expired');
}
